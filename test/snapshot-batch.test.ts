import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { HandsEngine, formatWindowsCompact } from "../src/engine/batch.js";
import { pickBestOcrLine, stripOcrIconNoise } from "../src/engine/matcher.js";
import { SnapshotStore } from "../src/engine/snapshot.js";
import { SafetyPolicyEngine } from "../src/safety/policy.js";
import { TelemetryStore } from "../src/sidecar/telemetry.js";
import {
  HandsError,
  type AxSnapshotResult,
  type IDriverClient,
  type OcrResult,
  type ScreenshotResult,
} from "../src/types.js";

class MockDriver implements IDriverClient {
  public calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  public failNextAxAction = false;
  public sparseAx = false;
  public frontmostApp = "Terminal";
  public frontmostPid = 99;

  async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params });
    switch (method) {
      case "list_windows":
        return {
          windows: [
            {
              window_id: 1001,
              pid: 42,
              app: String(params?.app ?? "Notes"),
              title: "Notes",
              bounds: { x: 10, y: 20, width: 800, height: 600 },
              is_frontmost: true,
              is_minimized: false,
            },
          ],
        } as T;
      case "ax_snapshot": {
        const snap: AxSnapshotResult = {
          app: String(params?.app ?? "Notes"),
          pid: 42,
          window_id: 1001,
          window_title: "Notes",
          window_bounds: { x: 10, y: 20, width: 800, height: 600 },
          nodes: this.sparseAx
            ? []
            : [
                {
                  ref: "@e1",
                  role: "AXButton",
                  label: "New Note",
                  value: null,
                  enabled: true,
                  focused: false,
                  is_secure: false,
                  bounds: { x: 100, y: 50, width: 40, height: 24 },
                  actions: ["AXPress"],
                  path: [0, 1],
                },
                {
                  ref: "@e2",
                  role: "AXTextArea",
                  label: "Editor",
                  value: "",
                  enabled: true,
                  focused: true,
                  is_secure: false,
                  bounds: { x: 200, y: 120, width: 400, height: 300 },
                  actions: ["AXSetValue"],
                  path: [0, 2],
                },
                {
                  ref: "@e3",
                  role: "AXButton",
                  label: "删除笔记",
                  value: null,
                  enabled: true,
                  focused: false,
                  is_secure: false,
                  bounds: { x: 600, y: 50, width: 60, height: 24 },
                  actions: ["AXPress"],
                  path: [0, 3],
                },
              ],
          truncated: false,
        };
        return snap as T;
      }
      case "ocr": {
        const ocr: OcrResult = {
          app: String(params?.app ?? "WeChat"),
          window_id: 1001,
          lines: [
            {
              text: "文件传输助手",
              confidence: 0.99,
              bounds: { x: 40, y: 120, width: 120, height: 24 },
              center: { x: 100, y: 132 },
            },
            {
              text: "确认支付",
              confidence: 0.98,
              bounds: { x: 300, y: 400, width: 80, height: 30 },
              center: { x: 340, y: 415 },
            },
          ],
        };
        return ocr as T;
      }
      case "screenshot": {
        const shot: ScreenshotResult = {
          mime_type: "image/png",
          data_base64: "iVBORw0KGgo=",
          width: 800,
          height: 600,
          logical_bounds: { x: 10, y: 20, width: 800, height: 600 },
          scale_x: 1,
          scale_y: 1,
          app: "WeChat",
          window_id: 1001,
          marks: params?.annotate
            ? [
                {
                  ref: "@m1",
                  index: 1,
                  source: "ocr",
                  role: "OCRText",
                  label: "文件传输助手",
                  bounds: { x: 40, y: 120, width: 120, height: 24 },
                  center: { x: 100, y: 132 },
                },
              ]
            : undefined,
        };
        return shot as T;
      }
      case "ax_action":
        if (this.failNextAxAction) {
          this.failNextAxAction = false;
          throw new HandsError({ code: "element_not_found", message: "AXPress unsupported" });
        }
        return { ok: true } as T;
      case "capture_focus_state":
        return { pid: this.frontmostPid, app: this.frontmostApp, cursor: { x: 50, y: 50 } } as T;
      case "focus_app": {
        const focusedApp = String(params?.app ?? "WPS Office");
        const focusedPid = typeof params?.pid === "number" ? params.pid : 42;
        this.frontmostApp = focusedApp;
        this.frontmostPid = focusedPid;
        return {
          ok: true,
          app: focusedApp,
          pid: focusedPid,
          window_id: 44590,
          title: focusedApp,
          bounds: { x: 0, y: 37, width: 1512, height: 847 },
          unminimized: true,
          relaunched: false,
          is_frontmost: true,
        } as T;
      }
      default:
        return { ok: true } as T;
    }
  }

  async close(): Promise<void> {}
}

describe("SnapshotStore & HandsEngine v0.2", () => {
  it("prefers background AXPress/AXSetValue, auto-infers HUD bounds, and restores focus", async () => {
    const driver = new MockDriver();
    const engine = new HandsEngine(driver, new SnapshotStore(), new SafetyPolicyEngine());

    const result = await engine.runBatch({
      restore_focus: true,
      restore_cursor: true,
      steps: [
        { action: "ax_snapshot", app: "Notes" },
        { action: "click", ref: "@e1" },
        { action: "type_text", ref: "@e2", text: "你好 Antigravity Hands" },
      ],
    });

    assert.equal(result.ok, true);
    assert.equal(result.completed_steps, 3);
    const hudShow = driver.calls.find((c) => c.method === "hud_show");
    assert.ok(hudShow?.params?.bounds, "expected automatic window bounds for HUD glow");
    assert.ok(driver.calls.some((c) => c.method === "hud_hide"));
    assert.ok(driver.calls.some((c) => c.method === "restore_focus_state"));
    assert.ok(driver.calls.some((c) => c.method === "ax_action" && c.params?.action === "press"));
    assert.ok(driver.calls.some((c) => c.method === "ax_action" && c.params?.action === "set_value"));
  });

  it("aborts batch immediately on destructive policy violation and still hides HUD", async () => {
    const driver = new MockDriver();
    const engine = new HandsEngine(driver, new SnapshotStore(), new SafetyPolicyEngine());

    const result = await engine.runBatch({
      steps: [
        { action: "ax_snapshot", app: "Notes" },
        { action: "click", ref: "@e3" },
        { action: "press_key", key: "enter" },
      ],
    });

    assert.equal(result.ok, false);
    assert.equal(result.completed_steps, 1);
    assert.match(result.aborted_reason ?? "", /policy_blocked/);
    assert.equal(driver.calls.some((c) => c.method === "press_key"), false);
    assert.ok(driver.calls.some((c) => c.method === "hud_hide"));
  });

  it("falls back to synthetic click when background AXPress fails", async () => {
    const driver = new MockDriver();
    driver.failNextAxAction = true;
    const engine = new HandsEngine(driver, new SnapshotStore(), new SafetyPolicyEngine());

    const snap = await engine.takeSnapshot({ app: "Notes" });
    const clickRes = await engine.clickTarget({ ref: "@e1", snapshot_id: snap.snapshot_id });

    assert.equal(clickRes.method, "synthetic_click");
    assert.equal(clickRes.x, 120);
    assert.equal(clickRes.y, 62);
  });

  it("hands_observe auto-augments sparse AX apps with clickable @m1 OCR refs", async () => {
    const driver = new MockDriver();
    driver.sparseAx = true;
    const engine = new HandsEngine(driver, new SnapshotStore(), new SafetyPolicyEngine());

    const obs = await engine.observe({ app: "WeChat" });
    assert.equal(obs.strategy, "ax+ocr");
    assert.equal(obs.ocr_count, 2);
    assert.match(obs.compact, /@m1 \(OCRText\) "文件传输助手"/);

    const clickRes = await engine.clickTarget({ ref: "@m1", snapshot_id: obs.snapshot_id });
    assert.equal(clickRes.method, "som_ocr_click");
    assert.equal(clickRes.x, 100);
    assert.equal(clickRes.y, 132);
  });

  it("blocks destructive Chinese OCR text clicks unless explicitly allowed", async () => {
    const driver = new MockDriver();
    const engine = new HandsEngine(driver, new SnapshotStore(), new SafetyPolicyEngine());

    await assert.rejects(
      () => engine.clickTarget({ app: "WeChat", ocr_text: "确认支付" }),
      (err: unknown) => err instanceof HandsError && err.code === "policy_blocked"
    );

    const allowed = await engine.clickTarget({
      app: "WeChat",
      ocr_text: "确认支付",
      allow_destructive: true,
    });
    assert.equal(allowed.method, "ocr_click");
    assert.equal(allowed.x, 340);
    assert.equal(allowed.y, 415);
  });

  it("saves Set-of-Marks screenshot annotations into SnapshotStore for @m1 clicking", async () => {
    const driver = new MockDriver();
    const engine = new HandsEngine(driver, new SnapshotStore(), new SafetyPolicyEngine());

    const { snapshot_id } = await engine.takeScreenshot({ app: "WeChat", annotate: true });
    assert.ok(snapshot_id);
    const clickRes = await engine.clickTarget({ ref: "@m1", snapshot_id });
    assert.equal(clickRes.method, "som_ocr_click");
    assert.equal(clickRes.x, 100);
    assert.equal(clickRes.y, 132);
  });

  it("supports hands_batch final_observe=true and updates HUD bounds after focus_app", async () => {
    const driver = new MockDriver();
    const engine = new HandsEngine(driver, new SnapshotStore(), new SafetyPolicyEngine());

    const res = await engine.runBatch({
      final_observe: true,
      final_observe_delay_ms: 10,
      steps: [
        { action: "focus_app", app: "WPS Office" },
        { action: "double_click", ocr_text: "文件传输助手", app: "WPS Office" },
      ],
    });

    assert.equal(res.ok, true);
    assert.ok(res.final_observe);
    assert.ok(res.final_snapshot_id);
    assert.equal(res.final_observe?.app, "WPS Office");
    const hudShows = driver.calls.filter((c) => c.method === "hud_show");
    assert.deepEqual(hudShows[1]?.params?.bounds, { x: 0, y: 37, width: 1512, height: 847 });
  });

  it("formats list_windows into compact visible + minimized sections", () => {
    const text = formatWindowsCompact({
      frontmost_app: "Terminal",
      windows: [
        {
          window_id: 1,
          pid: 10,
          app: "Terminal",
          title: "agy",
          bounds: { x: 0, y: 0, width: 900, height: 600 },
          is_frontmost: true,
          is_minimized: false,
        },
        {
          window_id: 2,
          pid: 20,
          app: "WPS Office",
          title: "首页",
          bounds: { x: 0, y: 37, width: 1512, height: 847 },
          is_frontmost: false,
          is_minimized: true,
        },
      ],
    });
    assert.match(text, /\[VISIBLE\]/);
    assert.match(text, /\[MINIMIZED \/ OTHER SPACE\]/);
    assert.match(text, /#2 \| WPS Office/);
  });

  it("ranks icon-prefixed and short OCR button labels ahead of long description paragraphs", () => {
    assert.equal(stripOcrIconNoise("/ Edit"), "Edit");
    assert.equal(stripOcrIconNoise("夕编辑"), "编辑");
    assert.equal(stripOcrIconNoise("上传图片.."), "上传图片");
    assert.equal(stripOcrIconNoise("+"), "+");

    const lines = [
      {
        text: "上传图片以自定义您的仓库社交媒体预览。",
        confidence: 0.99,
        bounds: { x: 400, y: 500, width: 320, height: 20 },
        center: { x: 560, y: 510 },
      },
      {
        text: "Edit repository metadata and description",
        confidence: 0.99,
        bounds: { x: 400, y: 300, width: 260, height: 20 },
        center: { x: 530, y: 310 },
      },
      {
        text: "/ Edit",
        confidence: 0.92,
        bounds: { x: 400, y: 560, width: 52, height: 26 },
        center: { x: 426, y: 573 },
      },
      {
        text: "上传图片..",
        confidence: 0.95,
        bounds: { x: 400, y: 600, width: 88, height: 24 },
        center: { x: 444, y: 612 },
      },
    ];

    assert.equal(pickBestOcrLine(lines, "Edit")?.text, "/ Edit");
    assert.equal(pickBestOcrLine(lines, "上传图片")?.text, "上传图片..");
    assert.equal(
      pickBestOcrLine(lines, "上传图片", { exclude: ".." })?.text,
      "上传图片以自定义您的仓库社交媒体预览。"
    );
  });

  it("skips silent background AXPress on web browsers so React/Vue web UI clicks fire reliably", async () => {
    const driver = new MockDriver();
    const engine = new HandsEngine(driver, new SnapshotStore(), new SafetyPolicyEngine());

    const snap = await engine.takeSnapshot({ app: "Google Chrome" });
    const clickRes = await engine.clickTarget({
      ref: "@e1",
      snapshot_id: snap.snapshot_id,
      prefer_background: true,
    });

    assert.equal(clickRes.method, "synthetic_click");
    assert.equal(
      driver.calls.some((c) => c.method === "ax_action"),
      false,
      "should not use silent background AXPress on Google Chrome"
    );
    assert.ok(driver.calls.some((c) => c.method === "click"));
  });

  it("skips silent background AXSetValue on web browsers so React/Vue controlled inputs update reliably", async () => {
    const driver = new MockDriver();
    const engine = new HandsEngine(driver, new SnapshotStore(), new SafetyPolicyEngine());

    const snap = await engine.takeSnapshot({ app: "Google Chrome" });
    const typeRes = await engine.typeText({
      ref: "@e2",
      snapshot_id: snap.snapshot_id,
      text: "antigravity-hands",
      prefer_background: true,
    });

    assert.equal(typeRes.method, "auto");
    assert.equal(
      driver.calls.some((c) => c.method === "ax_action"),
      false,
      "should not use silent background AXSetValue on Google Chrome"
    );
    assert.ok(driver.calls.some((c) => c.method === "type_text"));
  });

  it("auto-focuses target app on coordinate click/type/key and aborts with focus_mismatch if wrong app stays frontmost", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const stuckFrontDriver: IDriverClient = {
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === "capture_focus_state") {
          return { pid: 9999, app: "Antigravity" } as T;
        }
        if (method === "focus_app") {
          return {
            ok: true,
            app: "Google Chrome",
            pid: 537,
            window_id: 138,
            is_frontmost: false,
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };

    const engine = new HandsEngine(stuckFrontDriver, new SnapshotStore(), new SafetyPolicyEngine());

    await assert.rejects(
      () => engine.clickTarget({ app: "Google Chrome", x: 508, y: 101 }),
      (err: unknown) => (err as { code?: string })?.code === "focus_mismatch"
    );
    await assert.rejects(
      () => engine.typeText({ app: "Google Chrome", text: "https://dash.cloudflare.com" }),
      (err: unknown) => (err as { code?: string })?.code === "focus_mismatch"
    );
    await assert.rejects(
      () => engine.pressKeyOrChord({ app: "Google Chrome", key: "enter" }),
      (err: unknown) => (err as { code?: string })?.code === "focus_mismatch"
    );

    assert.equal(
      calls.some((c) => c.method === "click" || c.method === "type_text" || c.method === "press_key"),
      false,
      "must never send click/type/enter when Antigravity remained frontmost"
    );
  });

  it("enforces Read-Only Mode and focus checks on hands_batch hotkey and scroll steps", async () => {
    const driver = new MockDriver();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-batch-ro-"));
    try {
      const telemetry = new TelemetryStore({ dir: tmpDir, enabled: true });
      telemetry.updateRuntimePolicy({ read_only: true });
      const engine = new HandsEngine(driver, new SnapshotStore(), new SafetyPolicyEngine(), telemetry);

      const hkRes = await engine.runBatch({
        show_hud: false,
        steps: [{ action: "hotkey", keys: ["cmd", "a"] }],
      });
      assert.equal(hkRes.ok, false);
      assert.match(hkRes.aborted_reason ?? "", /policy_blocked/);

      const scRes = await engine.runBatch({
        show_hud: false,
        steps: [{ action: "scroll", x: 500, y: 400, delta_y: -200 }],
      });
      assert.equal(scRes.ok, false);
      assert.match(scRes.aborted_reason ?? "", /policy_blocked/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("routes click, type, key, scroll, and drag via background zero-focus PID delivery when supported (zero focus_app calls)", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const bgCapableDriver: IDriverClient = {
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === "health") {
          return {
            driver: "macos-swift",
            version: "0.8.0",
            os: "darwin",
            arch: "arm64",
            os_version: "15.8.2",
            permissions: { accessibility: true, screen_recording: true },
            capabilities: ["ax_tree", "background_ax", "background_pid_input", "background_window_input"],
            emergency_stopped: false,
          } as T;
        }
        if (method === "ax_snapshot") {
          return {
            app: "Google Chrome",
            pid: 537,
            window_id: 138,
            window_title: "Dashboard",
            window_bounds: { x: 100, y: 80, width: 1000, height: 700 },
            nodes: [
              {
                ref: "@e1",
                role: "AXButton",
                label: "Continue",
                value: null,
                enabled: true,
                focused: false,
                is_secure: false,
                bounds: { x: 200, y: 180, width: 100, height: 32 },
                actions: ["AXPress"],
                path: [0, 1],
              },
              {
                ref: "@e2",
                role: "AXTextField",
                label: "Search",
                value: "",
                enabled: true,
                focused: false,
                is_secure: false,
                bounds: { x: 200, y: 240, width: 260, height: 32 },
                actions: ["AXSetValue"],
                path: [0, 2],
              },
            ],
            truncated: false,
          } as T;
        }
        if (method === "click" || method === "scroll" || method === "drag") {
          return { ok: true, delivery: params?.background ? "background_window_pid" : "foreground" } as T;
        }
        if (method === "type_text" || method === "press_key" || method === "hotkey") {
          return { ok: true, delivery: params?.background ? "background_pid" : "foreground" } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bg-pid-"));
    try {
      const telemetry = new TelemetryStore({ dir: tmpDir, enabled: true });
      const engine = new HandsEngine(bgCapableDriver, new SnapshotStore(), new SafetyPolicyEngine(), telemetry);

      const batchRes = await engine.runBatch({
        show_hud: true,
        steps: [
          { action: "ax_snapshot", app: "Google Chrome" },
          { action: "click", ref: "@e1" },
          { action: "type_text", ref: "@e2", text: "后台中文123" },
          { action: "scroll", x: 500, y: 400, delta_y: -240, repeat: 2 },
          { action: "key", key: "pagedown" },
          { action: "drag", x1: 200, y1: 200, x2: 400, y2: 300 },
        ],
      });

      assert.equal(batchRes.ok, true);
      assert.equal(batchRes.completed_steps, 6);
      assert.equal(
        calls.some((c) => c.method === "focus_app"),
        false,
        "must NOT steal focus via focus_app during background zero-focus batch"
      );

      const clickCalls = calls.filter((c) => c.method === "click");
      assert.ok(clickCalls.length >= 2);
      assert.ok(clickCalls.every((c) => c.params?.background === true && c.params?.pid === 537));

      const typeCall = calls.find((c) => c.method === "type_text");
      assert.equal(typeCall?.params?.background, true);
      assert.equal(typeCall?.params?.pid, 537);

      const scrollCall = calls.find((c) => c.method === "scroll");
      assert.equal(scrollCall?.params?.background, true);

      const keyCall = calls.find((c) => c.method === "press_key");
      assert.equal(keyCall?.params?.background, true);

      const dragCall = calls.find((c) => c.method === "drag");
      assert.equal(dragCall?.params?.background, true);

      // HUD shows during background steps must disable mouse_yield so foreground work isn't interrupted
      const hudShows = calls.filter((c) => c.method === "hud_show");
      assert.ok(hudShows.length >= 6);
      assert.ok(hudShows.every((h) => h.params?.allow_mouse_yield === false));

      const stats = telemetry.readState().stats;
      assert.equal(stats.background_ops, 5);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to foreground with focus_mismatch guard when prefer_background=false or browser astral emoji", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const bgDriverStuckFocus: IDriverClient = {
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === "health") {
          return {
            driver: "macos-swift",
            version: "0.8.0",
            os: "darwin",
            arch: "arm64",
            os_version: "15.8.2",
            permissions: { accessibility: true, screen_recording: true },
            capabilities: ["ax_tree", "background_ax", "background_pid_input"],
            emergency_stopped: false,
          } as T;
        }
        if (method === "capture_focus_state") {
          return { pid: 9999, app: "Antigravity" } as T;
        }
        if (method === "focus_app") {
          return { ok: true, app: "Google Chrome", pid: 537, is_frontmost: false } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };

    const engine = new HandsEngine(bgDriverStuckFocus, new SnapshotStore(), new SafetyPolicyEngine());

    // Explicit prefer_background=false MUST enforce focus_mismatch guard
    await assert.rejects(
      () =>
        engine.clickTarget({
          app: "Google Chrome",
          x: 400,
          y: 300,
          prefer_background: false,
        }),
      (err: unknown) => (err as { code?: string })?.code === "focus_mismatch"
    );

    // Astral emoji on web browser falls back to foreground lossless clipboard (protected by focus_mismatch)
    await assert.rejects(
      () =>
        engine.typeText({
          app: "Google Chrome",
          text: "Ship 🚀",
        }),
      (err: unknown) => (err as { code?: string })?.code === "focus_mismatch"
    );

    assert.equal(
      calls.some((c) => c.method === "click" || c.method === "type_text"),
      false,
      "foreground fallback must abort cleanly when focus_app cannot activate target"
    );
  });

  it("uses Tier-1 background AXPress on Safari & WPS/WeChat while avoiding silent dropped postToPid coordinate clicks", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const smartDriver: IDriverClient = {
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === "health") {
          return {
            driver: "macos-swift",
            version: "0.8.1",
            os: "darwin",
            arch: "arm64",
            os_version: "15.8.2",
            permissions: { accessibility: true, screen_recording: true },
            capabilities: ["ax_tree", "background_ax", "background_pid_input", "background_window_input"],
            emergency_stopped: false,
          } as T;
        }
        if (method === "ax_snapshot") {
          return {
            app: String(params?.app ?? "Safari浏览器"),
            pid: 700,
            window_id: 4029,
            window_title: "Demo",
            window_bounds: { x: 100, y: 90, width: 720, height: 590 },
            nodes: [
              {
                ref: "@e1",
                role: "AXButton",
                label: "Submit",
                value: null,
                enabled: true,
                focused: false,
                is_secure: false,
                bounds: { x: 140, y: 180, width: 120, height: 40 },
                actions: ["AXPress"],
                path: [0, 1],
              },
            ],
            truncated: false,
          } as T;
        }
        if (method === "capture_focus_state") {
          return { pid: 700, app: "WPS Office" } as T;
        }
        if (method === "focus_app") {
          return { ok: true, app: String(params?.app ?? "WPS Office"), pid: 700, is_frontmost: true } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };

    const engine = new HandsEngine(smartDriver, new SnapshotStore(), new SafetyPolicyEngine());

    // 1. Safari AXButton -> uses Tier-1 background AXPress cleanly
    const safSnap = await engine.takeSnapshot({ app: "Safari浏览器" });
    const safBtnClick = await engine.clickTarget({ ref: "@e1", snapshot_id: safSnap.snapshot_id });
    assert.equal(safBtnClick.method, "background_ax_press");

    // 2. WPS Office coordinate click -> avoids silent dropped Qt postToPid click and routes to foreground
    const wpsCoordClick = await engine.clickTarget({ app: "WPS Office", x: 300, y: 260 });
    assert.equal(wpsCoordClick.method, "synthetic_click");
    const lastClick = calls.filter((c) => c.method === "click").at(-1);
    assert.equal(lastClick?.params?.background, undefined);

    // 3. Safari PageDown key -> still uses background PID delivery
    await engine.pressKeyOrChord({ app: "Safari浏览器", window_id: 4029, key: "pagedown" });
    const keyCall = calls.find((c) => c.method === "press_key");
    assert.equal(keyCall?.params?.background, true);
  });

  it("focuses the exact target window_id/pid when two processes share the same app name (dual Chrome guard)", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let frontPid = 83234;
    let frontWindowId = 10022;
    let allowSwitch = false;

    const dualChromeDriver: IDriverClient = {
      async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === "capture_focus_state") {
          return { pid: frontPid, app: "Google Chrome", window_id: frontWindowId } as T;
        }
        if (method === "focus_app") {
          if (allowSwitch) {
            frontPid = 508;
            frontWindowId = 352;
          }
          return {
            ok: true,
            app: "Google Chrome",
            pid: 508,
            window_id: 352,
            is_frontmost: true,
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };

    const engine = new HandsEngine(dualChromeDriver, new SnapshotStore(), new SafetyPolicyEngine());

    // Case 1: Another Chrome process (pid 83234, #10022) stays frontmost -> MUST abort with focus_mismatch
    await assert.rejects(
      () =>
        engine.clickTarget({
          app: "Google Chrome",
          window_id: 352,
          x: 200,
          y: 300,
          prefer_background: false,
        }),
      (err: unknown) => (err as { code?: string })?.code === "focus_mismatch"
    );
    assert.ok(
      calls.some((c) => c.method === "focus_app" && c.params?.window_id === 352),
      "must call focus_app when frontmost window_id differs even if app name matches"
    );
    assert.equal(
      calls.some((c) => c.method === "click"),
      false,
      "must not click into the wrong Chrome process"
    );

    // Case 2: focus_app switches to pid 508 (#352) -> click succeeds
    allowSwitch = true;
    const res = await engine.clickTarget({
      app: "Google Chrome",
      window_id: 352,
      x: 200,
      y: 300,
      prefer_background: false,
    });
    assert.equal(res.method, "synthetic_click");
    assert.equal(calls.filter((c) => c.method === "click").length, 1);
  });

  it("resolves cross-observe @eN/@mN refs across complementary same-window snapshots without resurrecting superseded or foreign-window refs", () => {
    const store = new SnapshotStore();

    // 1. Page 1 AX snapshot (@e1, @e2) on window 352
    const ax1 = store.save({
      app: "Google Chrome",
      pid: 508,
      window_id: 352,
      window_title: "Page 1",
      nodes: [
        {
          ref: "@e1",
          role: "AXButton",
          label: "Page 1 Button",
          value: null,
          enabled: true,
          focused: false,
          is_secure: false,
          bounds: { x: 10, y: 20, width: 80, height: 24 },
          actions: ["AXPress"],
          path: [0],
        },
        {
          ref: "@e2",
          role: "AXTextField",
          label: "Title",
          value: "",
          enabled: true,
          focused: false,
          is_secure: false,
          bounds: { x: 10, y: 60, width: 200, height: 28 },
          actions: ["AXSetValue"],
          path: [1],
        },
      ],
      truncated: false,
    });

    // 2. Follow-up OCR-only snapshot (@m1) on the SAME window 352
    store.saveMarks({
      app: "Google Chrome",
      pid: 508,
      window_id: 352,
      window_title: "Page 1",
      marks: [
        {
          index: 1,
          ref: "@m1",
          source: "ocr",
          role: "OCRText",
          label: "Save Draft",
          bounds: { x: 300, y: 20, width: 90, height: 28 },
          center: { x: 345, y: 34 },
        },
      ],
    });

    // Without snapshot_id, @e2 resolves via the complementary AX snapshot of window 352
    const resolvedAx = store.resolveRef("@e2");
    assert.equal(resolvedAx.snapshot.snapshot_id, ax1.snapshot_id);
    assert.equal(resolvedAx.node.label, "Title");

    // 3. Page 2 AX snapshot on the SAME window 352 (only @e1 exists now; @e2 is gone)
    const ax2 = store.save({
      app: "Google Chrome",
      pid: 508,
      window_id: 352,
      window_title: "Page 2",
      nodes: [
        {
          ref: "@e1",
          role: "AXButton",
          label: "Page 2 Button",
          value: null,
          enabled: true,
          focused: false,
          is_secure: false,
          bounds: { x: 20, y: 20, width: 90, height: 24 },
          actions: ["AXPress"],
          path: [0],
        },
      ],
      truncated: false,
    });

    // Complementary @m1 from same window still resolves even after ax2
    const resolvedOcr = store.resolveRef("@m1");
    assert.equal(resolvedOcr.node.label, "Save Draft");

    // Superseded @e2 from ax1 MUST NOT be resurrected now that ax2 exists
    assert.throws(
      () => store.resolveRef("@e2"),
      (err: unknown) => err instanceof HandsError && err.code === "element_not_found"
    );

    // Even after another OCR snapshot on window 352, @e1 resolves to ax2 (NOT ax1) and @e2 stays unresolvable
    store.saveMarks({
      app: "Google Chrome",
      pid: 508,
      window_id: 352,
      window_title: "Page 2",
      marks: [
        {
          index: 1,
          ref: "@m1",
          source: "ocr",
          role: "OCRText",
          label: "Publish",
          bounds: { x: 400, y: 20, width: 80, height: 28 },
          center: { x: 440, y: 34 },
        },
      ],
    });
    assert.equal(store.resolveRef("@e1").snapshot.snapshot_id, ax2.snapshot_id);
    assert.throws(
      () => store.resolveRef("@e2"),
      (err: unknown) => err instanceof HandsError && err.code === "element_not_found"
    );

    // 4. Snapshot from a DIFFERENT window (999) MUST NOT borrow refs from window 352
    store.saveMarks({
      app: "Google Chrome",
      pid: 508,
      window_id: 999,
      window_title: "Other Window",
      marks: [
        {
          index: 1,
          ref: "@m1",
          source: "ocr",
          role: "OCRText",
          label: "Other",
          bounds: { x: 10, y: 10, width: 40, height: 20 },
          center: { x: 30, y: 20 },
        },
      ],
    });
    assert.throws(
      () => store.resolveRef("@e1"),
      (err: unknown) => err instanceof HandsError && err.code === "element_not_found"
    );
  });

  it("recovers from single-char Vision OCR typos via high-threshold fuzzy matching without false positives or safety bypass", async () => {
    const mkLine = (text: string, y: number) => ({
      text,
      confidence: 0.95,
      bounds: { x: 100, y, width: 160, height: 28 },
      center: { x: 180, y: y + 14 },
    });

    // Real Spirula Studio OCR typo: "据" -> "掘"
    const typoLines = [
      mkLine("取消并返回首页", 100),
      mkLine("创建数掘集后开始训练", 200),
      mkLine("Exp0rt Video", 300),
    ];
    assert.equal(
      pickBestOcrLine(typoLines, "创建数据集后开始训练")?.text,
      "创建数掘集后开始训练"
    );
    assert.equal(pickBestOcrLine(typoLines, "Export Video")?.text, "Exp0rt Video");

    // Exact/substring match ALWAYS outranks fuzzy match
    const mixedLines = [
      mkLine("创建数掘集后开始训练", 100),
      mkLine("点击 创建数据集后开始训练 按钮", 200),
    ];
    assert.equal(
      pickBestOcrLine(mixedLines, "创建数据集后开始训练")?.text,
      "点击 创建数据集后开始训练 按钮"
    );

    // Guardrails: short buttons (< 5 chars), distinct digits, and trailing option letters MUST NOT fuzzy-match
    assert.equal(pickBestOcrLine([mkLine("导入视频", 100)], "导出视频"), null);
    assert.equal(pickBestOcrLine([mkLine("取消", 100)], "确认"), null);
    assert.equal(pickBestOcrLine([mkLine("Step 1", 100)], "Step 2"), null);
    assert.equal(pickBestOcrLine([mkLine("第 10 页", 100)], "第 11 页"), null);
    assert.equal(pickBestOcrLine([mkLine("Option A", 100)], "Option B"), null);
    assert.equal(
      pickBestOcrLine([mkLine("创建数掘集后开始训练", 100)], "创建数据集后开始训练", {
        exclude: "训练",
      }),
      null
    );

    // Safety policy must still block destructive intent even if OCR garbled a character in the matched text
    const destructiveTypoDriver: IDriverClient = {
      async call<T = unknown>(method: string): Promise<T> {
        if (method === "ocr") {
          return {
            app: "Spirula Studio",
            window_id: 700,
            lines: [mkLine("永久珊除当前数据集", 260)],
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };
    const engine = new HandsEngine(
      destructiveTypoDriver,
      new SnapshotStore(),
      new SafetyPolicyEngine()
    );
    await assert.rejects(
      () => engine.clickTarget({ app: "Spirula Studio", ocr_text: "永久删除当前数据集" }),
      (err: unknown) => err instanceof HandsError && err.code === "policy_blocked"
    );

    // Reverse: garbled query matching real destructive OCR text MUST also be blocked
    const reverseDriver: IDriverClient = {
      async call<T = unknown>(method: string): Promise<T> {
        if (method === "ocr") {
          return {
            app: "Spirula Studio",
            window_id: 700,
            lines: [mkLine("永久删除当前数据集", 260)],
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };
    const revEngine = new HandsEngine(reverseDriver, new SnapshotStore(), new SafetyPolicyEngine());
    await assert.rejects(
      () => revEngine.clickTarget({ app: "Spirula Studio", ocr_text: "永久珊除当前数据集" }),
      (err: unknown) => err instanceof HandsError && err.code === "policy_blocked"
    );

    // Symmetric digit guard & standalone single-letter guard
    assert.equal(pickBestOcrLine([mkLine("versio2", 100)], "version"), null);
    assert.equal(pickBestOcrLine([mkLine("B team", 100)], "A team"), null);
  });

  it("handles same-PID focus without false mismatch, rejects loose substring app matches, enforces post-call shot.app block, supersedes empty AX, keeps waitFor out of store, and rejects unknown batch actions", async () => {
    // 1. Same-PID focus when window_id is NOT explicitly requested succeeds when is_frontmost is true
    let samePidFront = { pid: 500, app: "Notes", window_id: 10 };
    const samePidDriver: IDriverClient = {
      async call<T = unknown>(method: string): Promise<T> {
        if (method === "capture_focus_state") return samePidFront as T;
        if (method === "focus_app") {
          samePidFront = { pid: 500, app: "Notes", window_id: 11 };
          return { ok: true, app: "Notes", pid: 500, window_id: 12, is_frontmost: true } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };
    const samePidEngine = new HandsEngine(samePidDriver, new SnapshotStore(), new SafetyPolicyEngine());
    const clickRes = await samePidEngine.clickTarget({
      app: "Notes",
      x: 50,
      y: 50,
      prefer_background: false,
    });
    assert.equal(clickRes.method, "synthetic_click");

    // 2. Loose substring: "1Password" frontmost must NOT satisfy target "Word"
    const looseDriver: IDriverClient = {
      async call<T = unknown>(method: string): Promise<T> {
        if (method === "capture_focus_state") return { pid: 99, app: "1Password", window_id: 1 } as T;
        if (method === "focus_app") return { ok: true, app: "1Password", pid: 99, is_frontmost: true } as T;
        return { ok: true } as T;
      },
      async close() {},
    };
    const looseEngine = new HandsEngine(looseDriver, new SnapshotStore(), new SafetyPolicyEngine());
    await assert.rejects(
      () => looseEngine.clickTarget({ app: "Word", x: 10, y: 10, prefer_background: false }),
      (err: unknown) =>
        err instanceof HandsError && (err.code === "focus_mismatch" || err.code === "policy_blocked")
    );

    // 3. Post-call shot.app block rejects unexpected blocked-app screenshot
    const postBlockDriver: IDriverClient = {
      async call<T = unknown>(method: string): Promise<T> {
        if (method === "screenshot") {
          return {
            mime_type: "image/jpeg",
            data_base64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
            width: 100,
            height: 100,
            logical_bounds: { x: 0, y: 0, width: 100, height: 100 },
            scale_x: 1,
            scale_y: 1,
            app: "1Password",
            window_id: 5,
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };
    const postBlockEngine = new HandsEngine(postBlockDriver, new SnapshotStore(), new SafetyPolicyEngine());
    await assert.rejects(
      () => postBlockEngine.takeScreenshot({ app: "Notes" }),
      (err: unknown) => err instanceof HandsError && err.code === "policy_blocked"
    );

    // 4. Empty AX snapshot supersedes prior @e1 while preserving complementary @m1
    const store = new SnapshotStore();
    store.save(
      {
        app: "Notes",
        pid: 1,
        window_id: 77,
        window_title: "W",
        nodes: [
          {
            ref: "@e1",
            role: "AXButton",
            label: "Old",
            value: null,
            enabled: true,
            focused: false,
            is_secure: false,
            bounds: { x: 0, y: 0, width: 10, height: 10 },
            actions: ["AXPress"],
            path: [0],
          },
        ],
        truncated: false,
      },
      "ax"
    );
    store.saveMarks({
      app: "Notes",
      pid: 1,
      window_id: 77,
      window_title: "W",
      marks: [
        {
          index: 1,
          ref: "@m1",
          source: "ocr",
          role: "OCRText",
          label: "Keep",
          bounds: { x: 0, y: 0, width: 10, height: 10 },
          center: { x: 5, y: 5 },
        },
      ],
    });
    store.save({ app: "Notes", pid: 1, window_id: 77, window_title: "W", nodes: [], truncated: false }, "ax");
    assert.throws(() => store.resolveRef("@e1"));
    assert.equal(store.resolveRef("@m1").node.label, "Keep");

    // 5. waitFor polling does not evict saved SnapshotStore entries
    const keptSnap = store.save(
      { app: "Notes", pid: 1, window_id: 88, window_title: "KeepMe", nodes: [], truncated: false },
      "ax"
    );
    let polls = 0;
    const waitDriver: IDriverClient = {
      async call<T = unknown>(method: string): Promise<T> {
        if (method === "ax_snapshot") {
          polls += 1;
          return {
            app: "Notes",
            pid: 1,
            window_id: 88,
            window_title: "KeepMe",
            nodes:
              polls >= 3
                ? [
                    {
                      ref: "@e1",
                      role: "AXButton",
                      label: "Ready",
                      value: null,
                      enabled: true,
                      focused: false,
                      is_secure: false,
                      bounds: { x: 0, y: 0, width: 20, height: 20 },
                      actions: ["AXPress"],
                      path: [0],
                    },
                  ]
                : [],
            truncated: false,
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };
    const waitEngine = new HandsEngine(waitDriver, store, new SafetyPolicyEngine());
    const found = await waitEngine.waitFor({ app: "Notes", label: "Ready", timeout_ms: 2000, poll_ms: 10 });
    assert.equal(found.matched, true);
    assert.ok(store.get(keptSnap.snapshot_id), "waitFor must not evict existing snapshots");

    // 6. Unknown runBatch action fails instead of silently succeeding
    const badBatch = await waitEngine.runBatch({
      steps: [{ action: "nonexistent_action" as "wait", ms: 0 }],
      show_hud: false,
    });
    assert.equal(badBatch.ok, false);
    assert.match(badBatch.steps[0]?.error?.message ?? badBatch.aborted_reason ?? "", /Unknown/i);

    // 7. Long type_text scales driver RPC timeout beyond 20s default
    let capturedTimeoutMs: number | undefined;
    const longTypeDriver: IDriverClient = {
      async call<T = unknown>(
        method: string,
        _params?: Record<string, unknown>,
        timeoutMs?: number
      ): Promise<T> {
        if (method === "health") {
          return {
            driver: "macos-swift",
            version: "0.9.0",
            os: "darwin",
            arch: "arm64",
            os_version: "15.8.2",
            permissions: { accessibility: true, screen_recording: true },
            capabilities: ["background_pid_input"],
            emergency_stopped: false,
          } as T;
        }
        if (method === "type_text") {
          capturedTimeoutMs = timeoutMs;
          return { ok: true, delivery: "background_pid" } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };
    const longEngine = new HandsEngine(longTypeDriver, new SnapshotStore(), new SafetyPolicyEngine());
    await longEngine.typeText({
      app: "Dia",
      window_id: 100,
      text: "长".repeat(3000),
    });
    assert.ok(
      typeof capturedTimeoutMs === "number" && capturedTimeoutMs >= 45_000,
      `expected scaled timeout >= 45000ms for 3000 chars, got ${String(capturedTimeoutMs)}`
    );
  });
});
