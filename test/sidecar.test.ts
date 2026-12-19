import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { HandsEngine } from "../src/engine/batch.js";
import { HandsScriptRunner } from "../src/engine/script.js";
import { SnapshotStore } from "../src/engine/snapshot.js";
import { SafetyPolicyEngine } from "../src/safety/policy.js";
import { HandsSidecarServer } from "../src/sidecar/server.js";
import { TelemetryStore } from "../src/sidecar/telemetry.js";
import { HandsError, type IDriverClient } from "../src/types.js";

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
    const telemetry = new TelemetryStore({
      dir: tmpDir,
      auditDir: path.join(tmpDir, "logs"),
      enabled: true,
    });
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

      // 3. Health + Windows endpoints (require token on all /api/* routes)
      const authHeaders = { "X-Sidecar-Token": "secret-sidecar-token" };
      const healthRes = await fetch(`${url}/api/health`, { headers: authHeaders });
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as {
        ok: boolean;
        health: { driver: string };
      };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.health.driver, "mock-driver");

      const winRes = await fetch(`${url}/api/windows`, { headers: authHeaders });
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

      const frameRes = await fetch(`${url}/api/frame`, { headers: authHeaders });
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
      const stateAfter2 = (await (await fetch(`${url}/api/state`, { headers: authHeaders })).json()) as {
        state: { frame_history: Array<{ id: string; app: string }> };
      };
      assert.equal(stateAfter2.state.frame_history.length, 2);
      const firstId = stateAfter2.state.frame_history[0]!.id;
      const replayRes = await fetch(`${url}/api/frame?id=${encodeURIComponent(firstId)}`, {
        headers: authHeaders,
      });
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

  it("streams live viewport frames automatically over SSE, deduplicates unchanged frames, and supports pause/pin via /api/live", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hands-live-"));
    const telemetry = new TelemetryStore({
      dir: tmpDir,
      auditDir: path.join(tmpDir, "logs"),
      enabled: true,
    });

    // Produce distinct JPEGs for ticks 1 & 2, identical on tick 3 (deduplicated), then distinct on tick 4+
    let shotCalls = 0;
    const seenTargets: Array<{ app?: string; window_id?: number }> = [];
    const liveDriver: IDriverClient = {
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "screenshot") {
          shotCalls += 1;
          seenTargets.push({
            app: typeof params?.app === "string" ? params.app : undefined,
            window_id: typeof params?.window_id === "number" ? params.window_id : undefined,
          });
          // Byte marker changes on calls 1, 2, 4+ (call 3 matches call 2)
          const marker = shotCalls === 3 ? 2 : shotCalls;
          const payload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, marker & 0xff, 0xff, 0xd9]).toString(
            "base64"
          );
          return {
            app: (typeof params?.app === "string" ? params.app : undefined) ?? "Google Chrome",
            window_id: (typeof params?.window_id === "number" ? params.window_id : undefined) ?? 138,
            width: 960,
            height: 600,
            logical_bounds: { x: 0, y: 0, width: 1504, height: 875 },
            mime_type: "image/jpeg",
            data_base64: payload,
            marks: [],
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };

    const sidecar = new HandsSidecarServer({
      port: 0,
      token: "live-token",
      telemetry,
      driverFactory: () => liveDriver,
      writeServerInfo: false,
      liveStream: true,
      liveActiveIntervalMs: 55,
      liveIdleIntervalMs: 65,
    });

    const sseAbort = new AbortController();
    try {
      const { url } = await sidecar.start();

      // Open SSE stream (triggers automatic live viewport streaming)
      const sseRes = await fetch(`${url}/api/events?token=live-token`, {
        signal: sseAbort.signal,
      });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();

      const received: Array<{
        state: {
          latest_frame: { id: string; is_live?: boolean; app: string | null } | null;
          frame_history: unknown[];
          stats: { total_ops: number };
        };
        live_stream: {
          enabled: boolean;
          streaming: boolean;
          frames_streamed: number;
          pinned: boolean;
          target_app: string | null;
          target_window_id: number | null;
        };
      }> = [];

      let buf = "";
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && received.filter((r) => r.live_stream.frames_streamed >= 2).length === 0) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep = buf.indexOf("\n\n");
        while (sep !== -1) {
          const chunk = buf.slice(0, sep).trim();
          buf = buf.slice(sep + 2);
          if (chunk.startsWith("data:")) {
            received.push(JSON.parse(chunk.slice(5).trim()));
          }
          sep = buf.indexOf("\n\n");
        }
      }

      const livePayload = received.find((r) => r.live_stream.frames_streamed >= 2);
      assert.ok(livePayload, "Expected at least 2 live frames streamed automatically over SSE");
      assert.equal(livePayload.live_stream.enabled, true);
      assert.equal(livePayload.live_stream.streaming, true);
      assert.equal(livePayload.state.latest_frame?.is_live, true);
      // Live ticks must NOT flood milestone frame_history or inflate total_ops
      assert.equal(livePayload.state.frame_history.length, 0);
      assert.equal(livePayload.state.stats.total_ops, 0);

      // /api/frame?id=<liveFrameId> serves the live JPEG directly from latest-frame.bin
      const liveId = livePayload.state.latest_frame!.id;
      const frameRes = await fetch(`${url}/api/frame?id=${encodeURIComponent(liveId)}`, {
        headers: { "X-Sidecar-Token": "live-token" },
      });
      assert.equal(frameRes.status, 200);
      const frameBytes = Buffer.from(await frameRes.arrayBuffer());
      assert.equal(frameBytes[0], 0xff);
      assert.equal(frameBytes[1], 0xd8);

      // Pinning a specific window via POST /api/live switches live stream target immediately
      const pinRes = await fetch(`${url}/api/live`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sidecar-Token": "live-token",
        },
        body: JSON.stringify({ app: "Finder", window_id: 777 }),
      });
      assert.equal(pinRes.status, 200);
      const pinJson = (await pinRes.json()) as {
        ok: boolean;
        live_stream: { pinned: boolean; target_app: string; target_window_id: number };
      };
      assert.equal(pinJson.ok, true);
      assert.equal(pinJson.live_stream.pinned, true);
      assert.equal(pinJson.live_stream.target_app, "Finder");
      assert.equal(pinJson.live_stream.target_window_id, 777);

      // Wait briefly for pinned capture tick
      await new Promise((r) => setTimeout(r, 150));
      assert.ok(
        seenTargets.some((t) => t.app === "Finder" && t.window_id === 777),
        "Expected live stream to capture the pinned Finder #777 window"
      );

      // Pausing via POST /api/live stops streaming cleanly
      const pauseRes = await fetch(`${url}/api/live`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sidecar-Token": "live-token",
        },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(pauseRes.status, 200);
      const pauseJson = (await pauseRes.json()) as {
        live_stream: { enabled: boolean; streaming: boolean };
      };
      assert.equal(pauseJson.live_stream.enabled, false);
      assert.equal(pauseJson.live_stream.streaming, false);

      const callsAtPause = shotCalls;
      await new Promise((r) => setTimeout(r, 180));
      assert.ok(shotCalls <= callsAtPause + 1, "Paused live stream must not keep capturing frames");
    } finally {
      sseAbort.abort();
      await sidecar.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back cleanly when Sidecar live stream hits 'No window found with window_id=...' without logging capture_error", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hands-stalewin-"));
    const telemetry = new TelemetryStore({
      dir: tmpDir,
      auditDir: path.join(tmpDir, "logs"),
      enabled: true,
    });
    // Seed state pointing at a closed window_id=314 (exact real-world Swift driver error message)
    telemetry.recordEvent({
      tool: "hands_focus_app",
      mode: "foreground",
      app: "Google Chrome",
      window_id: 314,
      summary: "Focused Chrome #314",
      ok: true,
    });

    const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0xff, 0xd9]).toString("base64");
    const requestedTargets: Array<{ app?: string; window_id?: number }> = [];
    const staleWinDriver: IDriverClient = {
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "screenshot") {
          const app = typeof params?.app === "string" ? params.app : undefined;
          const window_id = typeof params?.window_id === "number" ? params.window_id : undefined;
          requestedTargets.push({ app, window_id });
          if (window_id === 314) {
            throw new HandsError({
              code: "window_not_found",
              message: "No window found with window_id=314",
              retryable: true,
            });
          }
          return {
            app: app ?? "Google Chrome",
            window_id: 999,
            width: 960,
            height: 600,
            logical_bounds: { x: 0, y: 0, width: 1400, height: 860 },
            mime_type: "image/jpeg",
            data_base64: tinyJpeg,
            marks: [],
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };

    const sidecar = new HandsSidecarServer({
      port: 0,
      token: "stale-token",
      telemetry,
      driverFactory: () => staleWinDriver,
      writeServerInfo: false,
      liveStream: true,
      liveActiveIntervalMs: 55,
      liveIdleIntervalMs: 65,
    });

    const sseAbort = new AbortController();
    try {
      const { url } = await sidecar.start();
      const sseRes = await fetch(`${url}/api/events?token=stale-token`, {
        signal: sseAbort.signal,
      });
      assert.equal(sseRes.status, 200);

      // Wait for at least one fallback capture cycle
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !requestedTargets.some((t) => t.window_id === undefined)) {
        await new Promise((r) => setTimeout(r, 40));
      }

      assert.ok(
        requestedTargets.some((t) => t.app === "Google Chrome" && t.window_id === 314),
        "expected initial capture attempt against stale window_id=314"
      );
      assert.ok(
        requestedTargets.some((t) => t.app === "Google Chrome" && t.window_id === undefined),
        "expected automatic fallback to app-level screenshot(Google Chrome, undefined)"
      );

      const stateRes = (await (
        await fetch(`${url}/api/state`, { headers: { "X-Sidecar-Token": "stale-token" } })
      ).json()) as {
        live_stream: { frames_streamed: number; last_error: string | null };
        diagnostics: {
          anomaly_counts: Record<string, number>;
          error_counts?: Record<string, number>;
          error_ops?: number;
        };
      };
      assert.ok(stateRes.live_stream.frames_streamed >= 1);
      assert.equal(stateRes.live_stream.last_error, null);
      assert.equal(stateRes.diagnostics.error_counts?.capture_error ?? 0, 0);
      assert.equal(stateRes.diagnostics.anomaly_counts.hard_error ?? 0, 0);
      assert.equal(stateRes.diagnostics.error_ops ?? 0, 0);
    } finally {
      sseAbort.abort();
      await sidecar.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed auth on all GET /api/*, Host/Origin/Content-Type checks, SafetyPolicyEngine, frame ID validation, and clearHistory", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hands-sec-"));
    const telemetry = new TelemetryStore({
      dir: tmpDir,
      auditDir: path.join(tmpDir, "logs"),
      enabled: true,
    });
    const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x09, 0xff, 0xd9]).toString("base64");
    let shotAppOverride: string | undefined;
    const secDriver: IDriverClient = {
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "screenshot") {
          return {
            app: shotAppOverride ?? (typeof params?.app === "string" ? params.app : "Notes"),
            window_id: 101,
            width: 800,
            height: 600,
            logical_bounds: { x: 0, y: 0, width: 800, height: 600 },
            mime_type: "image/jpeg",
            data_base64: tinyJpeg,
            marks: [],
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };

    const sidecar = new HandsSidecarServer({
      port: 0,
      token: "   ", // empty/whitespace must fail closed to an auto-generated CSPRNG token
      telemetry,
      safety: new SafetyPolicyEngine(),
      driverFactory: () => secDriver,
      writeServerInfo: false,
      liveStream: false,
    });

    try {
      const { url, port } = await sidecar.start();
      assert.equal(sidecar.isTokenAutoGenerated(), true);
      const token = sidecar.getToken();
      assert.ok(token.length >= 24, "auto-generated token should have strong entropy");
      const auth = { "X-Sidecar-Token": token };

      // 1. Every GET /api/* requires token and never emits wildcard CORS
      for (const ep of [
        "/api/health",
        "/api/state",
        "/api/windows",
        "/api/frame",
        "/api/events",
        "/api/diagnostics",
      ]) {
        const res = await fetch(`${url}${ep}`);
        assert.equal(res.status, 401, `expected 401 for unauthenticated GET ${ep}`);
        assert.equal(res.headers.get("access-control-allow-origin"), null);
      }

      // 2. /ui.html never echoes the token when unauthenticated
      const anonHtml = await (await fetch(`${url}/ui.html`)).text();
      assert.equal(anonHtml.includes(token), false, "unauthenticated HTML must not leak token");

      // 3. Cross-origin Origin returns 403
      const badOrigin = await fetch(`${url}/api/state`, {
        headers: { ...auth, Origin: "https://evil.example" },
      });
      assert.equal(badOrigin.status, 403);

      // 4. Invalid Host header returns 403
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path: "/api/state",
            method: "GET",
            headers: { Host: "evil.example:9999", "X-Sidecar-Token": token },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(badHostStatus, 403);

      // 5. Non-JSON POST Content-Type returns 415
      const badCt = await fetch(`${url}/api/policy`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "text/plain" },
        body: "read_only=true",
      });
      assert.equal(badCt.status, 415);

      // 6. SafetyPolicyEngine blocks credential manager pre-call on capture, live, and focus
      for (const [ep, body] of [
        ["/api/capture", { app: "1Password" }],
        ["/api/live", { app: "1Password 7" }],
        ["/api/focus", { app: "Keychain Access" }],
      ] as const) {
        const res = await fetch(`${url}${ep}`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 403, `expected 403 blocking ${body.app} on ${ep}`);
      }

      // 7. Post-call shot.app block rejects unexpected blocked-app screenshot
      shotAppOverride = "1Password";
      const postBlock = await fetch(`${url}/api/capture`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ app: "Notes" }),
      });
      assert.equal(postBlock.status, 403);
      shotAppOverride = undefined;

      // 8. Valid capture, then verify unsafe/missing frame IDs return 404 (no fallback to latest-frame)
      const okCap = await fetch(`${url}/api/capture`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ app: "Notes" }),
      });
      assert.equal(okCap.status, 200);
      assert.equal((await fetch(`${url}/api/frame?id=../etc/passwd`, { headers: auth })).status, 404);
      assert.equal((await fetch(`${url}/api/frame?id=fr-doesnotexist`, { headers: auth })).status, 404);

      // 9. POST /api/clear removes latest-frame.bin too
      const clearRes = await fetch(`${url}/api/clear`, { method: "POST", headers: auth });
      assert.equal(clearRes.status, 200);
      assert.equal((await fetch(`${url}/api/frame`, { headers: auth })).status, 404);
    } finally {
      await sidecar.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
