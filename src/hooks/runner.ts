import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StdioDriverClient } from "../driver/client.js";
import { locateDriverBinary } from "../driver/locator.js";

interface StopHookPayload {
  terminationReason?: string;
}

const PID_FILE_PREFIX = "antigravity-hands-driver-";
const PID_FILE_SUFFIX = ".pid";

/**
 * Sends SIGUSR1 directly to any live native driver processes on Unix so their
 * active HUD hides and held modifier keys release in <1ms with zero spawn cost.
 */
export function signalLiveDrivers(): number {
  if (process.platform === "win32") return 0;

  let signaled = 0;
  const tmpDir = os.tmpdir();
  let entries: string[];
  try {
    entries = fs.readdirSync(tmpDir);
  } catch {
    return 0;
  }

  for (const name of entries) {
    if (!name.startsWith(PID_FILE_PREFIX) || !name.endsWith(PID_FILE_SUFFIX)) {
      continue;
    }
    const fullPath = path.join(tmpDir, name);
    try {
      const raw = fs.readFileSync(fullPath, "utf8").trim();
      const pid = Number.parseInt(raw, 10);
      if (!Number.isFinite(pid) || pid <= 0) {
        fs.rmSync(fullPath, { force: true });
        continue;
      }
      process.kill(pid, "SIGUSR1");
      signaled++;
    } catch {
      // Stale PID file from an exited driver — remove cleanly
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
