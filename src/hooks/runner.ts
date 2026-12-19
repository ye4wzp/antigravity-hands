import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StdioDriverClient } from "../driver/client.js";
import { locateDriverBinary } from "../driver/locator.js";

interface StopHookPayload {
  terminationReason?: string;
}

const PID_FILE_RE = /^antigravity-hands-driver-(\d+)\.pid$/;

/**
 * Private per-user runtime directory (mode 0700) for native driver PID files,
 * avoiding world-writable `/tmp` PID-planting and FIFO/symlink attacks.
 */
export function getRuntimeRunDir(): string {
  const override = process.env.ANTIGRAVITY_HANDS_RUN_DIR?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".gemini", "antigravity-hands", "run");
}

function isLiveDriverProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EPERM") return false;
  }
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return path.basename(out).startsWith("antigravity-hands-driver");
  } catch {
    return false;
  }
}

function safeReadPidFile(fullPath: string): number | null {
  try {
    const st = fs.lstatSync(fullPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 32) return null;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      return null;
    }
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(fullPath, flags);
    try {
      const buf = Buffer.alloc(32);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const raw = buf.subarray(0, n).toString("utf8").trim();
      if (!/^\d+$/.test(raw)) return null;
      const pid = Number.parseInt(raw, 10);
      return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Removes stale PID files belonging to dead/non-driver processes from the private
 * runtime directory (and legacy tmpdir entries owned by this user).
 */
export function sweepStalePidFiles(runDir = getRuntimeRunDir()): number {
  if (process.platform === "win32") return 0;
  let removed = 0;
  let entries: string[];
  try {
    const dirSt = fs.lstatSync(runDir);
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return 0;
    if (typeof process.getuid === "function" && dirSt.uid !== process.getuid()) return 0;
    entries = fs.readdirSync(runDir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const m = PID_FILE_RE.exec(name);
    if (!m) continue;
    const fullPath = path.join(runDir, name);
    const expectedPid = Number.parseInt(m[1]!, 10);
    const pid = safeReadPidFile(fullPath);
    if (pid === null || pid !== expectedPid || !isLiveDriverProcess(pid)) {
      try {
        const st = fs.lstatSync(fullPath);
        if (typeof process.getuid !== "function" || st.uid === process.getuid()) {
          fs.rmSync(fullPath, { force: true });
          removed += 1;
        }
      } catch {
        // ignore
      }
    }
  }
  return removed;
}

/**
 * Sends SIGUSR1 directly to verified live native driver processes on Unix so their
 * active HUD hides, in-flight input halts, and held modifier keys release in <1ms.
 */
export function signalLiveDrivers(runDir = getRuntimeRunDir()): number {
  if (process.platform === "win32") return 0;

  let signaled = 0;
  let entries: string[];
  try {
    const dirSt = fs.lstatSync(runDir);
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return 0;
    if (typeof process.getuid === "function" && dirSt.uid !== process.getuid()) return 0;
    entries = fs.readdirSync(runDir);
  } catch {
    return 0;
  }

  for (const name of entries) {
    const m = PID_FILE_RE.exec(name);
    if (!m) continue;
    const expectedPid = Number.parseInt(m[1]!, 10);
    const fullPath = path.join(runDir, name);
    const pid = safeReadPidFile(fullPath);
    if (pid === null || pid !== expectedPid || !isLiveDriverProcess(pid)) {
      try {
        fs.rmSync(fullPath, { force: true });
      } catch {
        // ignore
      }
      continue;
    }
    try {
      process.kill(pid, "SIGUSR1");
      signaled++;
    } catch {
      try {
        fs.rmSync(fullPath, { force: true });
      } catch {
        // ignore
      }
    }
  }

  return signaled;
}

/**
 * Antigravity lifecycle hook runner (`Stop` and `PostToolUse`).
 * Guarantees HUD cleanup and modifier-key release when a conversation turn
 * is canceled or errors mid-flight. Always returns quickly with `{}` on stdout.
 */
export async function runHook(eventName: string): Promise<void> {
  const rawStdin = await readStdinWithTimeout(120);
  let payload: StopHookPayload = {};
  try {
    if (rawStdin.trim()) {
      payload = JSON.parse(rawStdin) as StopHookPayload;
    }
  } catch {
    // ignore malformed stdin
  }

  const isStop = eventName === "stop" || eventName === "Stop";
  const reason = payload.terminationReason;
  const shouldRelease =
    isStop &&
    (!reason || reason === "USER_CANCELED" || reason === "ERROR");

  if (shouldRelease) {
    const signaled = signalLiveDrivers();
    // Fallback only if no live Unix driver was signaled (e.g. Windows or headless crash)
    if (signaled === 0) {
      const located = locateDriverBinary();
      if (located.resolvedPath) {
        const client = new StdioDriverClient({ defaultTimeoutMs: 1500, instanceTag: "hook" });
        try {
          await client.call("release_keys").catch(() => undefined);
        } finally {
          await client.close();
        }
      }
    }
  }

  process.stdout.write("{}\n");
}

function readStdinWithTimeout(timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    let data = "";
    const timer = setTimeout(() => {
      cleanup();
      resolve(data);
    }, timeoutMs);

    const onData = (chunk: Buffer | string) => {
      data += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    };
    const onEnd = () => {
      cleanup();
      resolve(data);
    };
    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.pause();
    };

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.resume();
  });
}
