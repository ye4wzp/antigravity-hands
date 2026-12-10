import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { HandsError, type DriverRequest, type DriverResponse, type IDriverClient } from "../types.js";
import { locateDriverBinary } from "./locator.js";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: NodeJS.Timeout;
  method: string;
}

const ISOLATED_BIN_SUBDIR = "antigravity-hands-bin";
const activeIsolatedBinaries = new Set<string>();
let exitCleanupRegistered = false;
let clientInstanceSeq = 0;

function registerIsolatedBinaryCleanup(): void {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once("exit", () => {
    for (const filePath of activeIsolatedBinaries) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
    activeIsolatedBinaries.clear();
  });
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function sweepStaleIsolatedBinaries(dir: string): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      const match = /-p(\d+)-\d+$/.exec(name);
      if (!match) continue;
      const ownerPid = Number.parseInt(match[1]!, 10);
      if (ownerPid !== process.pid && !isProcessAlive(ownerPid)) {
        try {
          fs.rmSync(path.join(dir, name), { force: true });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

/**
 * On macOS 14+/15+, ScreenCaptureKit/ReplayKit (`replayd`) keys XPC client sessions by
 * resolved executable path. Spawning two concurrent driver processes from the same path
 * (e.g. MCP + Sidecar or multiple MCP sessions) causes `replayd` to destroy both XPC ports
 * and enter a high-CPU reconnect spin loop with 1.8s screenshot timeouts.
 * Creating a per-instance APFS copy-on-write clone (`COPYFILE_CLONE`) gives each driver
 * process its own executable path at ~0 disk cost while preserving the embedded ad-hoc signature.
 */
export function prepareIsolatedMacBinary(sourceBinaryPath: string, instanceTag = "cli"): string {
  const safeTag = instanceTag.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20) || "cli";
  const dir = path.join(os.tmpdir(), ISOLATED_BIN_SUBDIR);
  fs.mkdirSync(dir, { recursive: true });
  sweepStaleIsolatedBinaries(dir);

  const base = path.basename(sourceBinaryPath);
  const destPath = path.join(dir, `${base}-${safeTag}-p${process.pid}-${++clientInstanceSeq}`);
  fs.rmSync(destPath, { force: true });
  try {
    fs.copyFileSync(sourceBinaryPath, destPath, fs.constants.COPYFILE_FICLONE);
  } catch {
    fs.copyFileSync(sourceBinaryPath, destPath);
  }
  fs.chmodSync(destPath, 0o755);
  registerIsolatedBinaryCleanup();
  activeIsolatedBinaries.add(destPath);
  return destPath;
}

export class StdioDriverClient implements IDriverClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, PendingCall>();
  private reqCounter = 0;
  private stderrTail: string[] = [];
  private binaryPathOverride?: string;
  private defaultTimeoutMs: number;
  private instanceTag: string;
  private isolateMacBinary: boolean;
  private isolatedBinaryPath: string | null = null;
  private closing = false;
  private onUnexpectedExit?: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string[];
    instanceTag: string;
  }) => void;

  constructor(options?: {
    binaryPath?: string;
    defaultTimeoutMs?: number;
    instanceTag?: string;
    isolateMacBinary?: boolean;
    onUnexpectedExit?: (info: {
      code: number | null;
      signal: NodeJS.Signals | null;
      stderrTail: string[];
      instanceTag: string;
    }) => void;
  }) {
    this.binaryPathOverride = options?.binaryPath;
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 20_000;
    this.instanceTag = options?.instanceTag ?? "client";
    this.isolateMacBinary =
      options?.isolateMacBinary ??
      (process.platform === "darwin" && !process.env.NODE_TEST_CONTEXT);
    this.onUnexpectedExit = options?.onUnexpectedExit;
  }

  public setUnexpectedExitHandler(
    handler: (info: {
      code: number | null;
      signal: NodeJS.Signals | null;
      stderrTail: string[];
      instanceTag: string;
    }) => void
  ): void {
    this.onUnexpectedExit = handler;
  }

  public getStderrTail(): string[] {
    return [...this.stderrTail];
  }

  private cleanupIsolatedBinary(): void {
    if (!this.isolatedBinaryPath) return;
    const target = this.isolatedBinaryPath;
    this.isolatedBinaryPath = null;
    activeIsolatedBinaries.delete(target);
    try {
      fs.rmSync(target, { force: true });
    } catch {
      // ignore
    }
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    const located = locateDriverBinary();
    const binaryPath = this.binaryPathOverride ?? located.resolvedPath;
    if (!binaryPath) {
      throw new HandsError({
        code: "driver_unavailable",
        message: `Native driver binary (${located.binaryName}) not found. ${located.buildHint}`,
        retryable: false,
        details: { searchedPaths: located.searchedPaths },
      });
    }

    let spawnPath = binaryPath;
    if (this.isolateMacBinary && process.platform === "darwin") {
      try {
        this.cleanupIsolatedBinary();
        spawnPath = prepareIsolatedMacBinary(binaryPath, this.instanceTag);
        this.isolatedBinaryPath = spawnPath;
      } catch {
        spawnPath = binaryPath;
      }
    }

    const child = spawn(spawnPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    this.closing = false;
    this.proc = child;
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.handleLine(line));

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (!text) return;
      for (const l of text.split(/\r?\n/)) {
        this.stderrTail.push(l);
        if (this.stderrTail.length > 50) this.stderrTail.shift();
      }
    });

    child.on("error", (err) => {
      this.failAllPending(
        new HandsError({
          code: "driver_unavailable",
          message: `Failed to spawn driver (${spawnPath}): ${err.message}`,
          retryable: true,
        })
      );
      this.proc = null;
      this.cleanupIsolatedBinary();
    });

    child.on("exit", (code, signal) => {
      const wasClosing = this.closing;
      const detail = this.stderrTail.slice(-5).join(" | ");
      this.failAllPending(
        new HandsError({
          code: "driver_unavailable",
          message: `Native driver exited unexpectedly (code=${code}, signal=${signal})${detail ? `: ${detail}` : ""}`,
          retryable: true,
        })
      );
      this.proc = null;
      this.cleanupIsolatedBinary();
      if (!wasClosing && this.onUnexpectedExit) {
        try {
          this.onUnexpectedExit({
            code,
            signal,
            stderrTail: [...this.stderrTail.slice(-5)],
            instanceTag: this.instanceTag,
          });
        } catch {
          // ignore callback errors
        }
      }
    });

    return child;
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: DriverResponse;
    try {
      msg = JSON.parse(trimmed) as DriverResponse;
    } catch {
      this.stderrTail.push(`[non-json stdout] ${trimmed.slice(0, 200)}`);
      return;
    }

    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);

    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      entry.reject(new HandsError(msg.error));
    }
  }

  private failAllPending(err: HandsError): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  public async call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T> {
    const proc = this.ensureProcess();
    const id = `r_${++this.reqCounter}`;
    const req: DriverRequest = params ? { id, method, params } : { id, method };
    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new HandsError({
            code: "timeout",
            message: `Driver call "${method}" timed out after ${effectiveTimeout}ms`,
            retryable: true,
          })
        );
      }, effectiveTimeout);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        method,
      });

      const payload = JSON.stringify(req) + "\n";
      proc.stdin.write(payload, "utf8", (writeErr) => {
        if (writeErr) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(
            new HandsError({
              code: "driver_unavailable",
              message: `Failed writing to driver stdin: ${writeErr.message}`,
              retryable: true,
            })
          );
        }
      });
    });
  }

  public async close(): Promise<void> {
    this.closing = true;
    if (!this.proc) {
      this.cleanupIsolatedBinary();
      return;
    }
    const child = this.proc;
    this.proc = null;

    try {
      child.stdin.end();
    } catch {
      // ignore
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    this.cleanupIsolatedBinary();
  }
}
