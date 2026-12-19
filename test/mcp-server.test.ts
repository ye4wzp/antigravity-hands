import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { McpStdioTransport } from "../src/mcp/protocol.js";
import { HandsMcpServer, SERVER_NAME } from "../src/mcp/server.js";
import type { IDriverClient } from "../src/types.js";

class StubDriver implements IDriverClient {
  async call<T = unknown>(method: string): Promise<T> {
    if (method === "health") {
      return {
        driver: "stub",
        version: "0.1.0",
        os: "darwin",
        arch: "arm64",
        os_version: "15.8.2",
        permissions: { accessibility: true, screen_recording: true },
        capabilities: ["ax_tree"],
        emergency_stopped: false,
      } as T;
    }
    if (method === "screenshot") {
      return {
        mime_type: "image/png",
        data_base64: "iVBORw0KGgo=",
        width: 100,
        height: 80,
        logical_bounds: { x: 0, y: 0, width: 100, height: 80 },
        scale_x: 1,
        scale_y: 1,
      } as T;
    }
    return { ok: true } as T;
  }
  async close(): Promise<void> {}
}

describe("MCP JSON-RPC protocol & HandsMcpServer", () => {
  it("handles initialize, tools/list, and tools/call over NDJSON stdio", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new HandsMcpServer(new StubDriver());
    const transport = new McpStdioTransport(input, output, (req) => server.handleRequest(req));
    transport.start();

    const received: Array<Record<string, unknown>> = [];
    output.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.trim()) received.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "hands_status", arguments: {} },
      }) + "\n"
    );
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "hands_screenshot", arguments: {} },
      }) + "\n"
    );

    await new Promise((r) => setTimeout(r, 120));

    assert.equal(received.length, 4);
    const initResult = received[0]?.result as { serverInfo: { name: string } };
    assert.equal(initResult.serverInfo.name, SERVER_NAME);

    const listResult = received[1]?.result as { tools: Array<{ name: string }> };
    assert.equal(listResult.tools.length, 13);
    assert.ok(listResult.tools.some((t) => t.name === "hands_script"));
    assert.ok(listResult.tools.some((t) => t.name === "hands_observe"));
    assert.ok(listResult.tools.some((t) => t.name === "hands_key"));
    assert.ok(listResult.tools.some((t) => t.name === "hands_batch"));

    const shotResult = received[3]?.result as { content: Array<{ type: string }> };
    assert.equal(shotResult.content[1]?.type, "image");
  });

  it("rejects null JSON-RPC payloads with -32600, supports Content-Type before Content-Length, redacts blocked window titles, and validates tool args", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const driver: IDriverClient = {
      async call<T = unknown>(method: string): Promise<T> {
        if (method === "list_windows") {
          return {
            frontmost_app: "Notes",
            windows: [
              {
                window_id: 1,
                pid: 10,
                app: "1Password",
                title: "My Secret Vault - Bank",
                bounds: { x: 0, y: 0, width: 500, height: 400 },
                is_frontmost: false,
                is_minimized: false,
              },
              {
                window_id: 2,
                pid: 11,
                app: "Notes",
                title: "Grocery List",
                bounds: { x: 0, y: 0, width: 500, height: 400 },
                is_frontmost: true,
                is_minimized: false,
              },
            ],
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };
    const server = new HandsMcpServer(driver);
    const transport = new McpStdioTransport(input, output, (req) => server.handleRequest(req));
    transport.start();

    const received: Array<Record<string, unknown>> = [];
    let buf = "";
    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const idx = buf.indexOf("\n");
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.startsWith("{")) received.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    // 1. Non-object JSON-RPC line (`null`) -> -32600
    input.write("null\n");

    // 2. Content-Length framing with Content-Type before Content-Length
    const body = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" });
    input.write(
      `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    );

    await new Promise((r) => setTimeout(r, 120));
    const errResp = received.find((r) => (r.error as { code?: number } | undefined)?.code === -32600);
    assert.ok(errResp, "expected -32600 Invalid Request for null JSON line");
    assert.ok(received.some((r) => r.id === 9), "expected ping response for Content-Length frame");

    // 3. hands_list_windows redacts blocked app titles
    const listRes = (await server.handleRequest({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "hands_list_windows", arguments: {} },
    })) as { content: Array<{ text?: string }> };
    const listText = listRes.content[0]?.text ?? "";
    assert.equal(listText.includes("My Secret Vault"), false, "blocked app window title must be redacted");
    assert.match(listText, /\[protected\]/);
    assert.match(listText, /Grocery List/);

    // 4. hands_type_text rejects missing/non-string text
    const badType = (await server.handleRequest({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "hands_type_text", arguments: { text: 123 } },
    })) as { isError?: boolean };
    assert.equal(badType.isError, true);

    // 5. hands_scroll rejects NaN
    const badScroll = (await server.handleRequest({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "hands_scroll", arguments: { x: Number.NaN, y: 100, delta_y: -100 } },
    })) as { isError?: boolean };
    assert.equal(badScroll.isError, true);
  });
});
