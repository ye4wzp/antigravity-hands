import type { Readable, Writable } from "node:stream";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type RpcHandler = (
  req: JsonRpcRequest
) => Promise<unknown | undefined>;

/**
 * Stdio JSON-RPC 2.0 transport supporting both MCP newline-delimited JSON
 * and LSP-style Content-Length framing on input. Always writes single-line
 * newline-delimited JSON per MCP stdio specification.
 */
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;

export class McpStdioTransport {
  private buffer = Buffer.alloc(0);
  private inFlight = new Set<Promise<void>>();
  private outputClosed = false;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly handler: RpcHandler
  ) {
    this.output.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
        this.outputClosed = true;
      }
    });
  }

  public start(): void {
    this.input.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (this.buffer.length + buf.length > MAX_BUFFER_BYTES) {
        this.buffer = Buffer.alloc(0);
        this.send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Request exceeds maximum buffer size" },
        });
        return;
      }
      this.buffer = Buffer.concat([this.buffer, buf]);
      this.drainBuffer();
    });
  }

  public async waitForIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private enqueue(raw: string): void {
    const task = this.processRawMessage(raw)
      .catch(() => undefined)
      .finally(() => {
        this.inFlight.delete(task);
      });
    this.inFlight.add(task);
  }

  private drainBuffer(): void {
    while (this.buffer.length > 0) {
      let start = 0;
      while (
        start < this.buffer.length &&
        (this.buffer[start] === 0x0a ||
          this.buffer[start] === 0x0d ||
          this.buffer[start] === 0x20 ||
          this.buffer[start] === 0x09)
      ) {
        start++;
      }
      if (start > 0) {
        this.buffer = this.buffer.subarray(start);
      }
      if (this.buffer.length === 0) return;

      const firstByte = this.buffer[0];
      const looksLikeHeader = firstByte !== 0x7b && firstByte !== 0x5b;
      if (looksLikeHeader) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        if (headerEnd !== -1 && headerEnd <= MAX_HEADER_BYTES) {
          const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
          if (/^content-(length|type):/im.test(headerText)) {
            const match = /^content-length:\s*(\d+)\s*$/im.exec(headerText);
            if (!match) {
              this.buffer = this.buffer.subarray(headerEnd + 4);
              continue;
            }
            const length = Number.parseInt(match[1]!, 10);
            if (!Number.isFinite(length) || length < 0 || length > MAX_BUFFER_BYTES) {
              this.buffer = Buffer.alloc(0);
              this.send({
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid Content-Length" },
              });
              return;
            }
            const bodyStart = headerEnd + 4;
            if (this.buffer.length < bodyStart + length) return;
            const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
            this.buffer = this.buffer.subarray(bodyStart + length);
            this.enqueue(body);
            continue;
          }
        } else if (
          this.buffer.length <= MAX_HEADER_BYTES &&
          /^content-(length|type):/i.test(this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString("ascii"))
        ) {
          return;
        }
      }

      const newlineIdx = this.buffer.indexOf(0x0a);
      if (newlineIdx === -1) return;
      const line = this.buffer.subarray(0, newlineIdx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(newlineIdx + 1);
      if (line.length > 0) {
        this.enqueue(line);
      }
    }
  }

  private async processRawMessage(raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      });
      return;
    }
    const req = parsed as JsonRpcRequest;

    const isNotification = req.id === undefined;
    try {
      const result = await this.handler(req);
      if (!isNotification) {
        this.send({
          jsonrpc: "2.0",
          id: req.id ?? null,
          result: result ?? {},
        });
      }
    } catch (err) {
      if (!isNotification) {
        const message = err instanceof Error ? err.message : String(err);
        const code =
          typeof (err as { rpcCode?: unknown })?.rpcCode === "number"
            ? (err as { rpcCode: number }).rpcCode
            : -32603;
        this.send({
          jsonrpc: "2.0",
          id: req.id ?? null,
          error: { code, message },
        });
      }
    }
  }

  public send(res: JsonRpcResponse): void {
    if (this.outputClosed || this.output.destroyed) return;
    try {
      this.output.write(JSON.stringify(res) + "\n", "utf8");
    } catch {
      this.outputClosed = true;
    }
  }
}
