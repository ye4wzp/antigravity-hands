import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { HandsError, type DriverRequest, type DriverResponse, type IDriverClient } from "../types.js";
import { locateDriverBinary } from "./locator.js";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export class StdioDriverClient implements IDriverClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, PendingCall>();
  private reqCounter = 0;
  private stderrTail: string[] = [];
  private binaryPathOverride?: string;
  private defaultTimeoutMs: number;

  constructor(options?: { binaryPath?: string; defaultTimeoutMs?: number }) {
    this.binaryPathOverride = options?.binaryPath;
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 20_000;
  }

  public getStderrTail(): string[] {
    return [...this.stderrTail];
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

    const child = spawn(binaryPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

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
          message: `Failed to spawn driver (${binaryPath}): ${err.message}`,
          retryable: true,
        })
      );
      this.proc = null;
    });

    child.on("exit", (code, signal) => {
      const detail = this.stderrTail.slice(-5).join(" | ");
      this.failAllPending(
        new HandsError({
          code: "driver_unavailable",
          message: `Native driver exited unexpectedly (code=${code}, signal=${signal})${detail ? `: ${detail}` : ""}`,
          retryable: true,
        })
      );
      this.proc = null;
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
    if (!this.proc) return;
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
  }
}
