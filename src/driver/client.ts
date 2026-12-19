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
  proc: ChildProcessWithoutNullStreams;
}

const activeIsolatedBinaries = new Set<string>();
const activeChildProcesses = new Set<ChildProcessWithoutNullStreams>();
let exitCleanupRegistered = false;
let clientInstanceSeq = 0;

function registerIsolatedBinaryCleanup(): void {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once("exit", () => {
    for (const child of activeChildProcesses) {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
      } catch {
        // best-effort
      }
    }
    activeChildProcesses.clear();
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
function removeIsolatedBinaryPath(filePath: string | null): void {
  if (!filePath) return;
  activeIsolatedBinaries.delete(filePath);
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore
  }
}

export function getIsolatedBinaryDir(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-hands", "run", "bin");
}

export function prepareIsolatedMacBinary(sourceBinaryPath: string, instanceTag = "cli"): string {
  const safeTag = instanceTag.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20) || "cli";
  const dir = getIsolatedBinaryDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  sweepStaleIsolatedBinaries(dir);
  // Also sweep legacy tmpdir clones from prior versions (<= 0.8.2)
  sweepStaleIsolatedBinaries(path.join(os.tmpdir(), "antigravity-hands-bin"));

  const base = path.basename(sourceBinaryPath);
  const destPath = path.join(dir, `${base}-${safeTag}-p${process.pid}-${++clientInstanceSeq}`);
  fs.rmSync(destPath, { force: true });
  try {
    fs.copyFileSync(sourceBinaryPath, destPath, fs.constants.COPYFILE_FICLONE);
  } catch {
    fs.copyFileSync(sourceBinaryPath, destPath);
  }
  fs.chmodSync(destPath, 0o700);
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
  private closingProcs = new WeakSet<ChildProcessWithoutNullStreams>();
  private procIsolatedPaths = new WeakMap<ChildProcessWithoutNullStreams, string>();
  private procReadlines = new WeakMap<ChildProcessWithoutNullStreams, readline.Interface>();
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

  public hasRunningProcess(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null && this.proc.signalCode === null);
  }

  private pushStderr(line: string): void {
    this.stderrTail.push(line);
    if (this.stderrTail.length > 50) this.stderrTail.shift();
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.hasRunningProcess() && this.proc) {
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
    let childIsolatedPath: string | null = null;
    if (this.isolateMacBinary && process.platform === "darwin") {
      try {
        spawnPath = prepareIsolatedMacBinary(binaryPath, this.instanceTag);
        childIsolatedPath = spawnPath;
      } catch {
        spawnPath = binaryPath;
      }
    }

    const child = spawn(spawnPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    registerIsolatedBinaryCleanup();
    activeChildProcesses.add(child);
    if (childIsolatedPath) {
      this.procIsolatedPaths.set(child, childIsolatedPath);
    }

    this.proc = child;
    this.isolatedBinaryPath = childIsolatedPath;

    // Prevent unhandled 'error' events (e.g. EPIPE when driver exits mid-write)
    child.stdin.on("error", () => {});

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.procReadlines.set(child, rl);
    rl.on("line", (line) => this.handleLine(line));

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (!text) return;
      for (const l of text.split(/\r?\n/)) {
        this.pushStderr(l);
      }
    });

    child.on("error", (err) => {
      activeChildProcesses.delete(child);
      this.failPendingFor(
        child,
        new HandsError({
          code: "driver_unavailable",
          message: `Failed to spawn driver (${spawnPath}): ${err.message}`,
          retryable: true,
        })
      );
      rl.close();
      if (this.proc === child) {
        this.proc = null;
        this.isolatedBinaryPath = null;
      }
      removeIsolatedBinaryPath(childIsolatedPath);
      this.procIsolatedPaths.delete(child);
    });

    child.on("exit", (code, signal) => {
      activeChildProcesses.delete(child);
      const wasClosing = this.closingProcs.has(child);
      const detail = this.stderrTail.slice(-5).join(" | ");
      this.failPendingFor(
        child,
        new HandsError({
          code: "driver_unavailable",
          message: `Native driver exited unexpectedly (code=${code}, signal=${signal})${detail ? `: ${detail}` : ""}`,
          retryable: true,
        })
      );
      rl.close();
      if (this.proc === child) {
        this.proc = null;
        this.isolatedBinaryPath = null;
      }
      removeIsolatedBinaryPath(childIsolatedPath);
      this.procIsolatedPaths.delete(child);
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
      this.pushStderr(`[non-json stdout] ${trimmed.slice(0, 200)}`);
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

  private failPendingFor(target: ChildProcessWithoutNullStreams, err: HandsError): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.proc !== target) continue;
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
    // Serialize before registering timer/pending so circular/BigInt throws never leak a timer
    const payload = JSON.stringify(req) + "\n";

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
        proc,
      });

      try {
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
      } catch (syncErr) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new HandsError({
            code: "driver_unavailable",
            message: `Failed writing to driver stdin: ${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
            retryable: true,
          })
        );
      }
    });
  }

  public async close(): Promise<void> {
    const child = this.proc;
    const isoPath = child ? (this.procIsolatedPaths.get(child) ?? this.isolatedBinaryPath) : this.isolatedBinaryPath;
    this.proc = null;
    this.isolatedBinaryPath = null;
    if (!child) {
      removeIsolatedBinaryPath(isoPath);
      return;
    }
    this.closingProcs.add(child);
    activeChildProcesses.delete(child);
    this.procReadlines.get(child)?.close();
    this.failPendingFor(
      child,
      new HandsError({
        code: "driver_unavailable",
        message: "Native driver client closed.",
        retryable: true,
      })
    );

    try {
      child.stdin.end();
    } catch {
      // ignore
    }

    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const onExit = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          child.off("exit", onExit);
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 1000);
        child.once("exit", onExit);
        try {
          child.kill("SIGTERM");
        } catch {
          child.off("exit", onExit);
          clearTimeout(timer);
          resolve();
        }
      });
    }
    removeIsolatedBinaryPath(isoPath);
    this.procIsolatedPaths.delete(child);
  }
}
