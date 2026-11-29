import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HandsEngine } from "../src/engine/batch.js";
import { HandsScriptRunner, formatScriptResultCompact } from "../src/engine/script.js";
import { SnapshotStore } from "../src/engine/snapshot.js";
import { SafetyPolicyEngine } from "../src/safety/policy.js";
import { HandsError, type AxSnapshotResult, type IDriverClient } from "../src/types.js";

class ScriptMockDriver implements IDriverClient {
  public calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  public page = 1;

  async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params });
    if (method === "focus_app") {
      return {
        ok: true,
        app: String(params?.app ?? "WPS Office"),
        pid: 100,
        window_id: 9001,
        title: "WPS Office",
        bounds: { x: 0, y: 37, width: 1512, height: 847 },
      } as T;
    }
    if (method === "press_key") {
      const rep = Number(params?.repeat ?? 1);
      if (params?.key === "pagedown") this.page += rep;
      return { ok: true, detail: `Pressed ${String(params?.key)} x${rep}` } as T;
    }
    if (method === "ax_snapshot") {
      const snap: AxSnapshotResult = {
        app: "WPS Office",
        pid: 100,
        window_id: 9001,
        window_title: `Slide ${this.page}/38`,
        window_bounds: { x: 0, y: 37, width: 1512, height: 847 },
        nodes: [
          {
            ref: "@e1",
            role: "AXStaticText",
            label: `第 ${this.page} / 38 页`,
            value: null,
            enabled: true,
            focused: false,
            is_secure: false,
            bounds: { x: 20, y: 800, width: 100, height: 20 },
            actions: [],
            path: [0],
          },
          {
            ref: "@e2",
            role: "AXButton",
            label: "确认支付",
            value: null,
            enabled: true,
            focused: false,
            is_secure: false,
            bounds: { x: 200, y: 400, width: 80, height: 30 },
            actions: ["AXPress"],
            path: [1],
          },
        ],
        truncated: false,
      };
      return snap as T;
    }
    if (method === "ocr") {
      return {
        app: "WPS Office",
        window_id: 9001,
        lines: [
          {
            text: `第 ${this.page} / 38 页`,
            confidence: 0.99,
            bounds: { x: 20, y: 800, width: 100, height: 20 },
            center: { x: 70, y: 810 },
          },
        ],
      } as T;
    }
    return { ok: true } as T;
  }

  async close(): Promise<void> {}
}

describe("HandsScriptRunner (Codex-style persistent JS sandbox)", () => {
  it("runs multi-step loops, persists state across calls, and returns observe output", async () => {
    const driver = new ScriptMockDriver();
    const safety = new SafetyPolicyEngine();
    const engine = new HandsEngine(driver, new SnapshotStore(), safety);
    const runner = new HandsScriptRunner(driver, engine, safety);

    const r1 = await runner.run({
      code: `
        state.win = await hands.focus("WPS Office");
        await hands.key("pagedown", { repeat: 29, delay_ms: 20 });
        const obs = await hands.observe({ app: "WPS Office", mode: "ax" });
        log("landed:", obs.window_title);
        return { p30: obs, lines: obs.lines, firstItem: obs.items[0] };
      `,
    });

    assert.equal(r1.ok, true);
    assert.equal(driver.page, 30);
    const formatted = formatScriptResultCompact(r1);
    assert.match(formatted, /第 30 \/ 38 页/);
    // Ensure nested obs was compacted (no redundant raw `text` dump inside nested object)
    assert.equal(formatted.includes('"text":'), false);
    assert.ok(driver.calls.some((c) => c.method === "hud_hide"));

    // Second call reuses persistent `state.win`
    const r2 = await runner.run({
      code: `return state.win.window_id;`,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.value, 9001);
  });

  it("blocks dangerous globals (process/require) and enforces SafetyPolicyEngine inside script", async () => {
    const driver = new ScriptMockDriver();
    const safety = new SafetyPolicyEngine();
    const engine = new HandsEngine(driver, new SnapshotStore(), safety);
    const runner = new HandsScriptRunner(driver, engine, safety);

    const escapeAttempt = await runner.run({
      code: `return typeof process;`,
    });
    assert.equal(escapeAttempt.ok, true);
    assert.equal(escapeAttempt.value, "undefined");

    const blockedClick = await runner.run({
      code: `
        const obs = await hands.observe({ app: "WPS Office", mode: "ax" });
        const ref = obs.find("确认支付");
        await hands.click(ref);
      `,
    });
    assert.equal(blockedClick.ok, false);
    assert.equal(blockedClick.error?.code, "policy_blocked");
  });

  it("enforces max_ops budget to stop runaway loops safely", async () => {
    const driver = new ScriptMockDriver();
    const safety = new SafetyPolicyEngine();
    const engine = new HandsEngine(driver, new SnapshotStore(), safety);
    const runner = new HandsScriptRunner(driver, engine, safety);

    const res = await runner.run({
      max_ops: 3,
      code: `
        for (let i = 0; i < 10; i++) {
          await hands.key("down");
        }
      `,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "policy_blocked");
    assert.match(res.error?.message ?? "", /max_ops/);
  });

  it("exposes item bounds/center and supports regex, findBelow, findNear, and isNearBottom across VM realm", async () => {
    const mockDriver: IDriverClient = {
      async call<T = unknown>(method: string): Promise<T> {
        if (method === "focus_app") {
          return {
            ok: true,
            app: "Google Chrome",
            pid: 200,
            window_id: 138,
            title: "Settings",
            bounds: { x: 0, y: 40, width: 1500, height: 860 },
          } as T;
        }
        if (method === "ocr") {
          return {
            app: "Google Chrome",
            window_id: 138,
            lines: [
              {
                text: "编辑仓库基本设置和权限",
                confidence: 0.99,
                bounds: { x: 400, y: 140, width: 220, height: 22 },
                center: { x: 510, y: 151 },
              },
              {
                text: "社交预览",
                confidence: 0.99,
                bounds: { x: 400, y: 660, width: 90, height: 24 },
                center: { x: 445, y: 672 },
              },
              {
                text: "上传图片以自定义您的仓库社交媒体预览。",
                confidence: 0.99,
                bounds: { x: 400, y: 700, width: 320, height: 20 },
                center: { x: 560, y: 710 },
              },
              {
                text: "夕编辑",
                confidence: 0.94,
                bounds: { x: 400, y: 790, width: 64, height: 28 },
                center: { x: 432, y: 804 },
              },
              {
                text: "上传图片..",
                confidence: 0.96,
                bounds: { x: 400, y: 835, width: 90, height: 24 },
                center: { x: 445, y: 847 },
              },
            ],
          } as T;
        }
        return { ok: true } as T;
      },
      async close() {},
    };

    const safety = new SafetyPolicyEngine();
    const engine = new HandsEngine(mockDriver, new SnapshotStore(), safety);
    const runner = new HandsScriptRunner(mockDriver, engine, safety);

    const res = await runner.run({
      code: `
        await hands.focus({ app: "Google Chrome", window_id: 138 });
        const obs = await hands.observe({ app: "Google Chrome", window_id: 138, mode: "ocr" });
        const editRef = obs.find(/Edit|编辑/i);
        const uploadRef = obs.find("上传图片");
        const belowEdit = obs.findBelow(/Social preview|社交预览/i, /Edit|编辑/i, { maxDy: 220 });
        const nearUpload = obs.findNear(belowEdit, /Upload|上传图片/i, { maxDist: 100 });
        const nearBottom = obs.isNearBottom(belowEdit);
        return {
          editRef,
          uploadRef,
          belowLabel: belowEdit?.label,
          belowBounds: belowEdit?.bounds,
          nearUploadLabel: nearUpload?.label,
          nearBottom,
        };
      `,
    });

    assert.equal(res.ok, true);
    const val = res.value as Record<string, unknown>;
    assert.equal(val.editRef, "@m4");
    assert.equal(val.uploadRef, "@m5");
    assert.equal(val.belowLabel, "夕编辑");
    assert.deepEqual(val.belowBounds, { x: 400, y: 790, width: 64, height: 28 });
    assert.equal(val.nearUploadLabel, "上传图片..");
    assert.equal(val.nearBottom, true);
  });

  it("supports zero-focus background execution in hands_script without calling focus_app or triggering mouse_yield", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const bgDriver: IDriverClient = {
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
        if (method === "ocr") {
          return {
            app: "Google Chrome",
            window_id: 3592,
            lines: [
              {
                text: "提交表单",
                confidence: 0.99,
                bounds: { x: 200, y: 200, width: 100, height: 32 },
                center: { x: 250, y: 216 },
              },
            ],
          } as T;
        }
        return { ok: true, delivery: params?.background ? "background_window_pid" : "foreground" } as T;
      },
      async close() {},
    };

    const safety = new SafetyPolicyEngine();
    const engine = new HandsEngine(bgDriver, new SnapshotStore(), safety);
    const runner = new HandsScriptRunner(bgDriver, engine, safety);

    const res = await runner.run({
      show_hud: true,
      code: `
        const obs = await hands.observe({ app: "Google Chrome", window_id: 3592, mode: "ocr" });
        await hands.click({ app: "Google Chrome", window_id: 3592, x: 250, y: 216 });
        await hands.type("后台零抢焦", { app: "Google Chrome", window_id: 3592 });
        await hands.scroll(250, 320, -240);
        await hands.key("pagedown");
        return obs.lines;
      `,
    });

    assert.equal(res.ok, true);
    assert.equal(calls.some((c) => c.method === "focus_app"), false);
    assert.equal(calls.find((c) => c.method === "click")?.params?.background, true);
    assert.equal(calls.find((c) => c.method === "type_text")?.params?.background, true);
    assert.equal(calls.find((c) => c.method === "scroll")?.params?.background, true);
    assert.equal(calls.find((c) => c.method === "press_key")?.params?.background, true);
    const hudShows = calls.filter((c) => c.method === "hud_show");
    assert.ok(hudShows.length >= 5);
    assert.ok(hudShows.every((h) => h.params?.allow_mouse_yield === false));
  });
});
