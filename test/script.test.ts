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
});
