import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AuditLogger,
  formatAuditOneLiner,
  formatAuditReport,
} from "../src/diagnostics/audit.js";
import { HandsMcpServer } from "../src/mcp/server.js";
import { SafetyPolicyEngine } from "../src/safety/policy.js";
import { HandsSidecarServer } from "../src/sidecar/server.js";
import { TelemetryStore } from "../src/sidecar/telemetry.js";
import { HandsError, type IDriverClient } from "../src/types.js";

describe("Runtime Audit Logger & 5 Anomaly Detectors", () => {
  it("detects all 5 anomaly classes, protects typed text privacy, and surfaces summary in hands_status", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-audit-all-"));
    const telemetryDir = path.join(tmpDir, "telemetry");
    const auditDir = path.join(tmpDir, "logs");

    try {
      const driver: IDriverClient = {
        async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
          if (method === "health") {
            return {
              driver: "macos-swift",
              version: "0.8.1",
              os: "darwin",
              arch: "arm64",
              os_version: "15.8.2",
              permissions: { accessibility: true, screen_recording: true },
              capabilities: ["ax_tree", "background_pid_input", "screencapturekit_in_memory"],
              emergency_stopped: false,
              rss_mb: 312.5,
              sck_circuit_open: true,
            } as T;
          }
          if (method === "ax_snapshot") {
            // Return 0 AX nodes so mode="auto" triggers ax_fallback_ocr
            return {
              app: String(params?.app ?? "Google Chrome"),
              pid: 500,
              window_id: 314,
              window_title: "Chrome",
              window_bounds: { x: 0, y: 50, width: 1200, height: 800 },
              nodes: [],
              truncated: false,
            } as T;
          }
          if (method === "ocr") {
            return {
              app: String(params?.app ?? "Google Chrome"),
              window_id: 314,
              capture_backend: "screencapture",
              sck_timed_out: true,
              lines: [
                {
                  text: "Submit",
                  confidence: 0.99,
                  bounds: { x: 100, y: 100, width: 80, height: 24 },
                  center: { x: 140, y: 112 },
                },
              ],
            } as T;
          }
          if (method === "screenshot") {
            return {
              mime_type: "image/jpeg",
              data_base64: Buffer.from("fake-jpeg").toString("base64"),
              width: 960,
              height: 540,
              logical_bounds: { x: 0, y: 50, width: 1200, height: 800 },
              scale_x: 0.8,
              scale_y: 0.675,
              app: "Google Chrome",
              window_id: 314,
              capture_backend: "screencapture",
              sck_timed_out: true,
            } as T;
          }
          if (method === "click" && params?.x === 9999) {
            throw new HandsError({
              code: "focus_mismatch",
              message: "Wrong Chrome process frontmost",
              retryable: true,
            });
          }
          return { ok: true, delivery: "background_pid" } as T;
        },
        async close() {},
      };

      const telemetry = new TelemetryStore({ dir: telemetryDir, enabled: true, auditDir });
      const server = new HandsMcpServer(driver, new SafetyPolicyEngine(), telemetry);

      // 1. Trigger driver_resource_warn via hands_status (rss_mb=312.5, sck_circuit_open=true)
      const status1 = (await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "hands_status", arguments: {} },
      })) as { content: Array<{ text?: string }> };
      assert.match(status1.content[0]?.text ?? "", /rss=312\.5MB/);
      assert.match(status1.content[0]?.text ?? "", /ScreenCaptureKit circuit breaker active/);

      // 2. Trigger ax_fallback_ocr + capture_degraded via mode="auto" observe
      await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "hands_observe", arguments: { app: "Google Chrome", mode: "auto" } },
      });

      // Explicit mode="ocr" should NOT increment ax_fallback_ocr (only capture_degraded)
      await server.handleRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "hands_observe", arguments: { app: "Google Chrome", mode: "ocr" } },
      });

      // 3. Trigger capture_degraded via screenshot
      await server.handleRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "hands_screenshot", arguments: { app: "Google Chrome" } },
      });

      // 4. Trigger script_arg_coerced while ensuring typed secret text is NEVER written to audit log
      const secretText = "SUPER_SECRET_TEXT_DO_NOT_LOG_987654";
      await server.handleRequest({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "hands_script",
          arguments: {
            show_hud: false,
            code: `
              await hands.type({ app: "Google Chrome", window_id: 314, text: "${secretText}" });
              await hands.scroll(400, 400, { app: "Google Chrome", window_id: 314, delta_y: -300, repeat: 2 });
            `,
          },
        },
      });

      // 5. Trigger hard error (focus_mismatch) on direct MCP tool call
      await server.handleRequest({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "hands_click",
          arguments: { app: "Google Chrome", x: 9999, y: 100, prefer_background: false },
        },
      });

      const summary = telemetry.audit.summarize({ hours: 24 });
      assert.equal(summary.anomaly_counts.driver_resource_warn, 1);
      assert.equal(summary.anomaly_counts.ax_fallback_ocr, 1, "only mode=auto ax=0 should emit ax_fallback_ocr");
      assert.ok((summary.anomaly_counts.capture_degraded ?? 0) >= 3);
      assert.equal(summary.anomaly_counts.script_arg_coerced, 2);
      assert.equal(summary.anomaly_counts.focus_mismatch, 1);
      assert.equal(summary.error_ops, 1);
      assert.ok(summary.warn_ops >= 5);

      // Privacy verification: raw typed secret must never exist in persisted audit logs
      const logFiles = fs.readdirSync(auditDir);
      assert.equal(logFiles.length, 1);
      const rawLog = fs.readFileSync(path.join(auditDir, logFiles[0]!), "utf8");
      assert.equal(rawLog.includes(secretText), false, "typed text must never leak into audit logs");

      // hands_status surfaces concise 24h summary line
      const status2 = (await server.handleRequest({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "hands_status", arguments: {} },
      })) as { content: Array<{ text?: string }> };
      const statusText = status2.content[0]?.text ?? "";
      assert.match(statusText, /recent_24h:/);
      assert.match(statusText, /errors=1/);
      assert.match(formatAuditOneLiner(summary), /anomalies=\[/);
      assert.match(formatAuditReport(summary), /Runtime Diagnostics Report/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed retention pruning, tolerates corrupt lines, and isolates TelemetryStore.clearHistory from persistent audit logs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-audit-prune-"));
    const telemetryDir = path.join(tmpDir, "telemetry");
    const auditDir = path.join(tmpDir, "logs");

    try {
      fs.mkdirSync(auditDir, { recursive: true });
      const now = new Date(2026, 11, 10, 14, 0, 0); // 2026-12-10 local

      // Create expired audit log (10 days old), recent audit log (2 days old), today's log (with a corrupt line), and unrelated files
      const expiredPath = path.join(auditDir, "audit-2026-11-30.jsonl");
      const recentPath = path.join(auditDir, "audit-2026-12-08.jsonl");
      const todayPath = path.join(auditDir, "audit-2026-12-10.jsonl");
      const unrelatedPath = path.join(auditDir, "keep-me-notes.txt");
      const badDatePath = path.join(auditDir, "audit-2026-02-31.jsonl");

      fs.writeFileSync(expiredPath, JSON.stringify({ ts: "2026-11-30T01:00:00.000Z", source: "mcp", tool: "hands_click", ok: true, severity: "info", summary: "old" }) + "\n");
      fs.writeFileSync(recentPath, JSON.stringify({ ts: "2026-12-08T12:00:00.000Z", source: "mcp", tool: "hands_click", ok: true, severity: "info", summary: "recent" }) + "\n");
      fs.writeFileSync(
        todayPath,
        "NOT_VALID_JSON_LINE\n" +
          JSON.stringify({
            ts: new Date(now.getTime() - 10 * 60 * 1000).toISOString(),
            source: "mcp",
            tool: "hands_click",
            ok: false,
            severity: "error",
            error_code: "element_not_found",
            anomalies: ["hard_error"],
            summary: "missing button",
          }) +
          "\n"
      );
      fs.writeFileSync(unrelatedPath, "user notes");
      fs.writeFileSync(badDatePath, "malformed date name");

      const logger = new AuditLogger({ dir: auditDir, enabled: true, retentionDays: 7 });
      const pruneRes = logger.pruneOldFiles(now);
      assert.equal(pruneRes.aborted, false);
      assert.equal(pruneRes.pruned, 1);
      assert.equal(fs.existsSync(expiredPath), false, "expired audit file should be pruned");
      assert.equal(fs.existsSync(recentPath), true, "recent audit file must be kept");
      assert.equal(fs.existsSync(todayPath), true, "today audit file must be kept");
      assert.equal(fs.existsSync(unrelatedPath), true, "non-audit files must never be touched");
      assert.equal(fs.existsSync(badDatePath), true, "invalid calendar date filenames must not be blindly deleted");

      // Corrupt line counted explicitly and file NOT deleted
      const sum = logger.summarize({ hours: 24, now });
      assert.equal(sum.corrupt_lines, 1);
      assert.equal(sum.error_ops, 1);
      assert.equal(fs.existsSync(todayPath), true);

      // Fail-closed: if auditDir is unreadable (file instead of directory), prune aborts cleanly without throwing
      const notADir = path.join(tmpDir, "file-not-dir");
      fs.writeFileSync(notADir, "block");
      const brokenLogger = new AuditLogger({ dir: notADir, enabled: true });
      const failPrune = brokenLogger.pruneOldFiles(now);
      assert.equal(failPrune.aborted, true);
      assert.equal(failPrune.pruned, 0);
      assert.ok(failPrune.error);

      // Cross-storage check: Sidecar /api/clear clears live timeline but preserves persistent audit logs
      const telemetry = new TelemetryStore({ dir: telemetryDir, enabled: true, audit: logger });
      telemetry.recordEvent({
        tool: "hands_click",
        mode: "foreground",
        app: "Google Chrome",
        summary: "click @(10,20)",
        ok: true,
      });
      const sidecar = new HandsSidecarServer({
        port: 0,
        telemetry,
        writeServerInfo: false,
        liveStream: false,
        driverFactory: () => ({
          async call<T>() {
            return { ok: true } as T;
          },
          async close() {},
        }),
      });
      const { url } = await sidecar.start();
      try {
        // Verify UI contains new alert badge & Issues tab
        const uiHtml = await (await fetch(`${url}/ui.html`)).text();
        assert.match(uiHtml, /id="diagAlertBtn"/);
        assert.match(uiHtml, /id="panel-issues"/);

        // Clear live timeline via POST /api/clear
        const clearRes = await fetch(`${url}/api/clear`, { method: "POST" });
        assert.equal(clearRes.status, 200);
        assert.equal(telemetry.readState().events.length, 0);

        // Persistent diagnostics endpoint must STILL have our error & ops intact!
        const diagRes = (await (await fetch(`${url}/api/diagnostics?hours=24`)).json()) as {
          ok: boolean;
          diagnostics: { total_ops: number; error_ops: number; recent_issues: unknown[] };
        };
        assert.equal(diagRes.ok, true);
        assert.ok(diagRes.diagnostics.total_ops >= 1);

        const stateRes = (await (await fetch(`${url}/api/state`)).json()) as {
          diagnostics: { window_hours: number; error_ops: number };
        };
        assert.equal(stateRes.diagnostics.window_hours, 24);
      } finally {
        await sidecar.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
