import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { HandsEngine } from "../src/engine/batch.js";
import { HandsScriptRunner } from "../src/engine/script.js";
import { SnapshotStore } from "../src/engine/snapshot.js";
import { SafetyPolicyEngine } from "../src/safety/policy.js";
import { HandsSidecarServer } from "../src/sidecar/server.js";
import { TelemetryStore } from "../src/sidecar/telemetry.js";
import type { IDriverClient } from "../src/types.js";

function createMockDriver(): IDriverClient {
  const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  return {
    async call<T = unknown>(method: string): Promise<T> {
      switch (method) {
        case "health":
          return {
            driver: "mock-driver",
            version: "0.6.0",
            os: "darwin",
            arch: "arm64",
            os_version: "15.8.2",
            permissions: { accessibility: true, screen_recording: true },
            capabilities: ["ax_tree", "som_annotate", "hud_glow"],
            emergency_stopped: false,
          } as T;
        case "list_windows":
          return {
            frontmost_app: "Notes",
            windows: [
              {
                window_id: 101,
                pid: 42,
                app: "Notes",
                title: "Daily Plan",
                bounds: { x: 0, y: 0, width: 900, height: 600 },
                is_frontmost: true,
                is_minimized: false,
              },
            ],
          } as T;
        case "screenshot":
          return {
            app: "Notes",
            window_id: 101,
            width: 900,
            height: 600,
            logical_bounds: { x: 0, y: 0, width: 900, height: 600 },
            mime_type: "image/jpeg",
            data_base64: tinyJpeg,
            marks: [
              {
                index: 1,
                ref: "@m1",
                label: "New Note",
                role: "AXButton",
                source: "ax",
                bounds: { x: 10, y: 10, width: 80, height: 30 },
                center: { x: 50, y: 25 },
              },
            ],
          } as T;
        case "focus_app":
          return { focused: true, app: "Notes", window_id: 101 } as T;
        case "hud_show":
        case "hud_hide":
        case "release_keys":
        case "reset_stop":
          return { ok: true } as T;
        default:
          return { ok: true } as T;
      }
    },
    async close() {},
  };
}

describe("Antigravity.app Hands Live Console Sidecar", () => {
  it("serves UI, enforces token auth, captures live frames, and halts hands_script via one-click Emergency Stop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hands-sidecar-"));
    const telemetry = new TelemetryStore({ dir: tmpDir, enabled: true });
    const mockDriver = createMockDriver();
    const sidecar = new HandsSidecarServer({
      port: 0,
      token: "secret-sidecar-token",
      telemetry,
      driverFactory: () => mockDriver,
      writeServerInfo: false,
    });

    try {
      const { url } = await sidecar.start();

      // 1. UI & preload endpoints
      const uiRes = await fetch(`${url}/ui.html`);
      assert.equal(uiRes.status, 200);
      const html = await uiRes.text();
      assert.match(html, /Hands Live Console/);

      const preloadRes = await fetch(`${url}/preload.js`);
      assert.equal(preloadRes.status, 200);

      // 2. Auth enforcement on POST mutations
      const unauthStop = await fetch(`${url}/api/stop`, { method: "POST" });
      assert.equal(unauthStop.status, 401);

      // 3. Health + Windows endpoints
      const healthRes = await fetch(`${url}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as {
        ok: boolean;
        health: { driver: string };
      };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.health.driver, "mock-driver");

      const winRes = await fetch(`${url}/api/windows`);
      assert.equal(winRes.status, 200);
      const winJson = (await winRes.json()) as { ok: boolean; windows: unknown[] };
      assert.equal(winJson.windows.length, 1);

      // 4. On-demand SoM Capture -> updates telemetry & serves binary /api/frame
      const capRes = await fetch(`${url}/api/capture`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sidecar-Token": "secret-sidecar-token",
        },
        body: JSON.stringify({ app: "Notes", annotate: true }),
      });
      assert.equal(capRes.status, 200);
      const capJson = (await capRes.json()) as {
        ok: boolean;
        frame: { annotated: boolean; marks_count: number };
      };
      assert.equal(capJson.ok, true);
      assert.equal(capJson.frame.annotated, true);
      assert.equal(capJson.frame.marks_count, 1);

      const frameRes = await fetch(`${url}/api/frame`);
      assert.equal(frameRes.status, 200);
      assert.equal(frameRes.headers.get("content-type"), "image/jpeg");
      const frameBytes = Buffer.from(await frameRes.arrayBuffer());
      assert.equal(frameBytes[0], 0xff);
      assert.equal(frameBytes[1], 0xd8);

      // 5. One-click Emergency Stop immediately halts HandsScriptRunner, and Reset resumes it
      const stopRes = await fetch(`${url}/api/stop`, {
        method: "POST",
        headers: { "X-Sidecar-Token": "secret-sidecar-token" },
      });
      assert.equal(stopRes.status, 200);
      assert.equal(telemetry.isEmergencyStopRequested(), true);

      const safety = new SafetyPolicyEngine();
      const engine = new HandsEngine(mockDriver, new SnapshotStore(), safety, telemetry);
      const runner = new HandsScriptRunner(mockDriver, engine, safety, telemetry);

      const blockedRun = await runner.run({
        code: `await hands.focus("Notes"); return "should-not-run";`,
      });
      assert.equal(blockedRun.ok, false);
      assert.equal(blockedRun.error?.code, "emergency_stop");

      const resetRes = await fetch(`${url}/api/reset`, {
        method: "POST",
        headers: { "X-Sidecar-Token": "secret-sidecar-token" },
      });
      assert.equal(resetRes.status, 200);
      assert.equal(telemetry.isEmergencyStopRequested(), false);

      const okRun = await runner.run({
        code: `await hands.focus("Notes"); return "resumed-ok";`,
      });
      assert.equal(okRun.ok, true);
      assert.equal(okRun.value, "resumed-ok");

      // 6. Frame history scrubber serves multiple distinct historical frames
      const cap2Res = await fetch(`${url}/api/capture`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sidecar-Token": "secret-sidecar-token",
        },
        body: JSON.stringify({ app: "Calculator", annotate: false }),
      });
      assert.equal(cap2Res.status, 200);
      const stateAfter2 = (await (await fetch(`${url}/api/state`)).json()) as {
        state: { frame_history: Array<{ id: string; app: string }> };
      };
      assert.equal(stateAfter2.state.frame_history.length, 2);
      const firstId = stateAfter2.state.frame_history[0]!.id;
      const replayRes = await fetch(`${url}/api/frame?id=${encodeURIComponent(firstId)}`);
      assert.equal(replayRes.status, 200);

      // 7. Live Read-Only Observe Mode blocks mutating scripts while allowing observe/screenshot
      const roOn = await fetch(`${url}/api/policy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sidecar-Token": "secret-sidecar-token",
        },
        body: JSON.stringify({ read_only: true }),
      });
      assert.equal(roOn.status, 200);

      const blockedFocus = await runner.run({
        code: `await hands.focus("Notes"); return "blocked";`,
      });
      assert.equal(blockedFocus.ok, false);
      assert.equal(blockedFocus.error?.code, "policy_blocked");

      const allowedShot = await runner.run({
        code: `const s = await hands.screenshot("Notes"); return s.width;`,
      });
      assert.equal(allowedShot.ok, true);
      assert.equal(allowedShot.value, 900);

      // 8. App Scope Lock restricts automation to explicitly locked apps
      const scopeRes = await fetch(`${url}/api/policy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sidecar-Token": "secret-sidecar-token",
        },
        body: JSON.stringify({ read_only: false, add_allowed_app: "Notes" }),
      });
      assert.equal(scopeRes.status, 200);

      const blockedOther = await runner.run({
        code: `await hands.focus("WeChat"); return "nope";`,
      });
      assert.equal(blockedOther.ok, false);
      assert.equal(blockedOther.error?.code, "policy_blocked");

      const allowedNotes = await runner.run({
        code: `await hands.focus("Notes"); return "notes-ok";`,
      });
      assert.equal(allowedNotes.ok, true);
      assert.equal(allowedNotes.value, "notes-ok");
    } finally {
      await sidecar.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
