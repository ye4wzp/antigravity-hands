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
});
