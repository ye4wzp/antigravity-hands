import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { HandsEngine } from "../src/engine/batch.js";
import { HandsScriptRunner, formatScriptResultCompact } from "../src/engine/script.js";
import { SnapshotStore } from "../src/engine/snapshot.js";
import { SafetyPolicyEngine } from "../src/safety/policy.js";
import { TelemetryStore } from "../src/sidecar/telemetry.js";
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

  it("supports object-style & two-arg overloads across windows/focus/observe/screenshot/click/type/key/scroll/drag without silent no-ops", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const driver: IDriverClient = {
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
        if (method === "list_windows") {
          return { windows: [], frontmost_app: "Google Chrome" } as T;
        }
        if (method === "focus_app") {
          return {
            ok: true,
            app: String(params?.app ?? "Google Chrome"),
            pid: 508,
            window_id: Number(params?.window_id ?? 352),
            title: "Suno",
            bounds: { x: 0, y: 53, width: 1496, height: 871 },
            is_frontmost: true,
          } as T;
        }
        if (method === "capture_focus_state") {
          return { pid: 508, app: "Google Chrome", window_id: 352 } as T;
        }
        if (method === "ocr") {
          return {
            app: "Google Chrome",
            window_id: Number(params?.window_id ?? 352),
            lines: [
              {
                text: "确认",
                confidence: 0.99,
                bounds: { x: 200, y: 200, width: 60, height: 24 },
                center: { x: 230, y: 212 },
              },
            ],
          } as T;
        }
        if (method === "screenshot") {
          return {
            mime_type: "image/jpeg",
            data_base64: Buffer.from("fake").toString("base64"),
            width: 1024,
            height: 596,
            logical_bounds: { x: 0, y: 53, width: 1496, height: 871 },
            scale_x: 1,
            scale_y: 1,
            app: "Google Chrome",
            window_id: Number(params?.window_id ?? 352),
          } as T;
        }
        return { ok: true, delivery: params?.background ? "background_window_pid" : "foreground" } as T;
      },
      async close() {},
    };

    const safety = new SafetyPolicyEngine();
    const engine = new HandsEngine(driver, new SnapshotStore(), safety);
    const runner = new HandsScriptRunner(driver, engine, safety);

    const res = await runner.run({
      show_hud: false,
      code: `
        await hands.windows({ include_minimized: false });
        await hands.focus("Google Chrome", { window_id: 352 });
        await hands.observe("Google Chrome", { window_id: 352, mode: "ocr" });
        await hands.screenshot("Google Chrome", { window_id: 352, annotate: false });
        await hands.click(120, 340, { app: "Google Chrome", window_id: 352 });
        await hands.type({ app: "Google Chrome", window_id: 352, text: "OXIAPI 盯价告警", method: "clipboard", prefer_background: false });
        await hands.key({ app: "Google Chrome", window_id: 352, keys: ["cmd", "t"], prefer_background: false });
        await hands.key("cmd+a", { app: "Google Chrome", window_id: 352 });
        await hands.scroll(700, 650, { app: "Google Chrome", window_id: 352, delta_y: -500, repeat: 8, delay_ms: 50 });
        await hands.scroll({ app: "Google Chrome", window_id: 352, x: 700, y: 500, delta_y: -550, repeat: 2 });
        await hands.scroll({ app: "Google Chrome", window_id: 352, x: 650, y: 550, direction: "down", amount: 12 });
        await hands.drag({ x1: 10, y1: 20, x2: 30, y2: 40, duration_ms: 150 });
        return "all_ok";
      `,
    });

    assert.equal(res.ok, true, res.error?.message);
    assert.equal(res.value, "all_ok");

    const winCall = calls.find((c) => c.method === "list_windows");
    assert.equal(winCall?.params?.include_minimized, false);

    const focusCall = calls.find((c) => c.method === "focus_app");
    assert.equal(focusCall?.params?.app, "Google Chrome");
    assert.equal(focusCall?.params?.window_id, 352);

    const ocrCall = calls.find((c) => c.method === "ocr");
    assert.equal(ocrCall?.params?.window_id, 352);

    const shotCall = calls.find((c) => c.method === "screenshot");
    assert.equal(shotCall?.params?.window_id, 352);
    assert.equal(shotCall?.params?.annotate, false);

    const clickCall = calls.find((c) => c.method === "click");
    assert.equal(clickCall?.params?.x, 120);
    assert.equal(clickCall?.params?.y, 340);

    const typeCall = calls.find((c) => c.method === "type_text");
    assert.equal(typeCall?.params?.text, "OXIAPI 盯价告警");
    assert.equal(typeCall?.params?.method, "clipboard");

    const hotkeyCalls = calls.filter((c) => c.method === "hotkey");
    assert.equal(hotkeyCalls.length, 2);
    assert.deepEqual(hotkeyCalls[0]?.params?.keys, ["cmd", "t"]);
    assert.deepEqual(hotkeyCalls[1]?.params?.keys, ["cmd", "a"]);

    const scrollCalls = calls.filter((c) => c.method === "scroll");
    assert.equal(scrollCalls.length, 3);
    assert.equal(scrollCalls[0]?.params?.delta_y, -500);
    assert.equal(scrollCalls[0]?.params?.repeat, 8);
    assert.equal(scrollCalls[0]?.params?.window_id, 352);
    assert.equal(scrollCalls[1]?.params?.x, 700);
    assert.equal(scrollCalls[1]?.params?.delta_y, -550);
    assert.equal(scrollCalls[1]?.params?.repeat, 2);
    assert.equal(scrollCalls[2]?.params?.delta_y, -120);
    assert.equal(scrollCalls[2]?.params?.repeat, 12);

    const dragCall = calls.find((c) => c.method === "drag");
    assert.equal(dragCall?.params?.x1, 10);
    assert.equal(dragCall?.params?.y2, 40);
    assert.equal(dragCall?.params?.duration_ms, 150);

    // Invalid calls must fail loudly instead of silently typing "" or scrolling NaN
    const badType = await runner.run({
      show_hud: false,
      code: `await hands.type({ app: "Google Chrome" });`,
    });
    assert.equal(badType.ok, false);
    assert.equal(badType.error?.code, "internal_error");

    const badKey = await runner.run({
      show_hud: false,
      code: `await hands.key({ app: "Google Chrome" });`,
    });
    assert.equal(badKey.ok, false);
    assert.equal(badKey.error?.code, "internal_error");

    const badScroll = await runner.run({
      show_hud: false,
      code: `await hands.scroll({ delta_y: -200 });`,
    });
    assert.equal(badScroll.ok, false);
    assert.equal(badScroll.error?.code, "internal_error");
  });

  it("supports ObserveItem.name, hands.click(item), hands.type(ref|item, text), and cross-observe refs in scripts", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const driver: IDriverClient = {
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
            app: "Google Chrome",
            pid: 508,
            window_id: 352,
            window_title: "Publish",
            window_bounds: { x: 0, y: 40, width: 1400, height: 860 },
            nodes: [
              {
                ref: "@e62",
                role: "AXButton",
                label: "上传封面",
                value: null,
                enabled: true,
                focused: false,
                is_secure: false,
                bounds: { x: 100, y: 200, width: 120, height: 32 },
                actions: ["AXPress"],
                path: [0, 1],
              },
              {
                ref: "@e88",
                role: "AXTextField",
                label: "填写标题",
                value: "",
                enabled: true,
                focused: false,
                is_secure: false,
                bounds: { x: 100, y: 300, width: 300, height: 34 },
                actions: ["AXSetValue"],
                path: [0, 2],
              },
            ],
            truncated: false,
          } as T;
        }
        if (method === "ocr") {
          return {
            app: "Google Chrome",
            window_id: 352,
            lines: [
              {
                text: "填写标题",
                confidence: 0.99,
                bounds: { x: 100, y: 300, width: 80, height: 24 },
                center: { x: 140, y: 312 },
              },
            ],
          } as T;
        }
        return { ok: true, delivery: "background_window_pid" } as T;
      },
      async close() {},
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hands-script-"));
    try {
      const telemetry = new TelemetryStore({
        dir: tmpDir,
        auditDir: path.join(tmpDir, "logs"),
        enabled: true,
      });
      const safety = new SafetyPolicyEngine();
      const engine = new HandsEngine(driver, new SnapshotStore(), safety, telemetry);
      const runner = new HandsScriptRunner(driver, engine, safety, telemetry);

      const res = await runner.run({
        show_hud: false,
        code: `
          const ax = await hands.observe({ app: "Google Chrome", window_id: 352, mode: "ax" });
          const ocr = await hands.observe({ app: "Google Chrome", window_id: 352, mode: "ocr" });
          const coverBtn = ax.findItem("上传封面");
          const titleItem = ax.findItem("填写标题");
          const nameMatchesLabel = titleItem.name === titleItem.label;
          const jsonHasNoDupName = !JSON.stringify(titleItem).includes('"name"');

          // 1. Click @e62 without snapshot_id even though OCR observe ran last
          await hands.click("@e62");
          // 2. Click ObserveItem directly (auto-carries ref + snapshot_id)
          await hands.click(coverBtn);
          // 3. Reversed hands.type(ref, text)
          await hands.type(titleItem.ref, "经开区不一YOUNG-V13");
          // 4. Reversed hands.type(item, text, opts)
          await hands.type(titleItem, "新标题", { clear_first: true });
          // 5. Canonical hands.type(text, item, opts)
          await hands.type("最终标题", titleItem, { clear_first: true });
          // 6. Both args look like refs -> keep canonical (text="@e62", ref="@e88") without swapping
          await hands.type("@e62", "@e88");

          return {
            nameMatchesLabel,
            jsonHasNoDupName,
            ocrCount: ocr.ocr_count,
            itemSnap: titleItem.snapshot_id === ax.snapshot_id,
          };
        `,
      });

      assert.equal(res.ok, true, res.error?.message);
      assert.deepEqual({ ...(res.value as Record<string, unknown>) }, {
        nameMatchesLabel: true,
        jsonHasNoDupName: true,
        ocrCount: 1,
        itemSnap: true,
      });

      const typeCalls = calls.filter((c) => c.method === "type_text");
      assert.equal(typeCalls.length, 4);
      assert.equal(typeCalls[0]?.params?.text, "经开区不一YOUNG-V13");
      assert.equal(typeCalls[1]?.params?.text, "新标题");
      assert.equal(typeCalls[1]?.params?.clear_first, true);
      assert.equal(typeCalls[2]?.params?.text, "最终标题");
      assert.equal(typeCalls[2]?.params?.clear_first, true);
      assert.equal(typeCalls[3]?.params?.text, "@e62");

      // Two direct clicks on @e62 + four clicks before background typing on @e88
      const clickCalls = calls.filter((c) => c.method === "click");
      assert.equal(clickCalls.length, 6);
      assert.equal(clickCalls[0]?.params?.x, 160);
      assert.equal(clickCalls[0]?.params?.y, 216);
      assert.equal(clickCalls[1]?.params?.x, 160);
      assert.equal(clickCalls[1]?.params?.y, 216);

      // Reversed calls should surface script_arg_coerced audit warnings
      const auditSummary = telemetry.audit.summarize({ hours: 1 });
      assert.equal(auditSummary.anomaly_counts.script_arg_coerced, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("avoids unhandledRejection on timeout, serializes cyclic/BigInt/Date outputs safely, and emits 0 script_arg_coerced for official object overloads", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-script-hard-"));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const telemetry = new TelemetryStore({
        dir: tmpDir,
        auditDir: path.join(tmpDir, "logs"),
        enabled: true,
      });
      const seenWaitApps: Array<string | undefined> = [];
      const driver: IDriverClient = {
        async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
          if (method === "health") {
            return {
              driver: "macos-swift",
              version: "0.8.2",
              os: "darwin",
              arch: "arm64",
              os_version: "15.8.2",
              permissions: { accessibility: true, screen_recording: true },
              capabilities: ["background_pid_input"],
              emergency_stopped: false,
            } as T;
          }
          if (method === "ax_snapshot") {
            seenWaitApps.push(typeof params?.app === "string" ? params.app : undefined);
            return {
              app: String(params?.app ?? "Notes"),
              pid: 1,
              window_id: 42,
              window_title: "Doc",
              nodes: [
                {
                  ref: "@e1",
                  role: "AXButton",
                  label: "Done",
                  value: null,
                  enabled: true,
                  focused: false,
                  is_secure: false,
                  bounds: { x: 0, y: 0, width: 40, height: 20 },
                  actions: ["AXPress"],
                  path: [0],
                },
              ],
              truncated: false,
            } as T;
          }
          return { ok: true, delivery: "background_pid", app: "Notes", pid: 1, window_id: 42, is_frontmost: true } as T;
        },
        async close() {},
      };
      const safety = new SafetyPolicyEngine();
      const engine = new HandsEngine(driver, new SnapshotStore(), safety, telemetry);
      const runner = new HandsScriptRunner(driver, engine, safety, telemetry);

      // 1. Timeout aborts wait cleanly without unhandledRejection
      const timedOut = await runner.run({
        show_hud: false,
        timeout_ms: 80,
        code: `await hands.wait(5000); return "late";`,
      });
      assert.equal(timedOut.ok, false);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${String(unhandled[0])}`);

      // 2. Cyclic object, BigInt, Date return serialization & target inheritance + 0 coercion warnings
      const ok = await runner.run({
        show_hud: false,
        code: `
          await hands.observe({ app: "Notes", mode: "ax" });
          await hands.waitFor({ label: "Done", timeout_ms: 500 });
          await hands.type({ text: "hello", app: "Notes", window_id: 42 });
          await hands.key({ key: "enter", app: "Notes", window_id: 42 });
          await hands.scroll({ x: 100, y: 100, delta_y: -120, app: "Notes", window_id: 42 });
          const obj = { count: 42n, when: new Date("2026-01-01T00:00:00.000Z") };
          obj.self = obj;
          log(obj);
          return obj;
        `,
      });
      assert.equal(ok.ok, true, ok.error?.message);
      const formatted = formatScriptResultCompact(ok);
      assert.match(formatted, /"count":\s*"42"/);
      assert.match(formatted, /2026-01-01T00:00:00\.000Z/);
      assert.match(formatted, /\[Circular\]/);
      assert.ok(seenWaitApps.length >= 2 && seenWaitApps[1] === "Notes", "waitFor must inherit active app");
      const summary = telemetry.audit.summarize({ hours: 1 });
      assert.equal(summary.anomaly_counts.script_arg_coerced ?? 0, 0);

      // 3. hands.sleep alias + actionable null-target errors on click(null) and type(text, null)
      const sleepRun = await runner.run({
        show_hud: false,
        code: `await hands.sleep(10); return "slept";`,
      });
      assert.equal(sleepRun.ok, true, sleepRun.error?.message);
      assert.equal(sleepRun.value, "slept");

      const nullClick = await runner.run({
        show_hud: false,
        code: `const obs = await hands.observe({ app: "Notes", mode: "ax" }); await hands.click(obs.find("NonexistentButton"));`,
      });
      assert.equal(nullClick.ok, false);
      assert.equal(nullClick.error?.code, "element_not_found");
      assert.match(nullClick.error?.message ?? "", /obs\.find\(\)/);

      let typedUnexpectedly = false;
      const strictTypeDriver: IDriverClient = {
        async call<T = unknown>(method: string): Promise<T> {
          if (method === "type_text") typedUnexpectedly = true;
          if (method === "ax_snapshot") {
            return {
              app: "Notes",
              pid: 1,
              window_id: 42,
              window_title: "Doc",
              nodes: [],
              truncated: false,
            } as T;
          }
          return { ok: true } as T;
        },
        async close() {},
      };
      const strictRunner = new HandsScriptRunner(
        strictTypeDriver,
        new HandsEngine(strictTypeDriver, new SnapshotStore(), safety, telemetry),
        safety,
        telemetry
      );
      const nullType = await strictRunner.run({
        show_hud: false,
        code: `const obs = await hands.observe({ app: "Notes", mode: "ax" }); await hands.type("do not type blindly", obs.find("MissingInput"));`,
      });
      assert.equal(nullType.ok, false);
      assert.equal(nullType.error?.code, "element_not_found");
      assert.equal(typedUnexpectedly, false, "hands.type(text, null) must never blindly type into focused field");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
