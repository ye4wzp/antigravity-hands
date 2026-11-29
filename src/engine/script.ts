import vm from "node:vm";
import {
  HandsError,
  type FocusAppResult,
  type FocusState,
  type IDriverClient,
  type ListWindowsResult,
  type ObserveMode,
  type Rect,
  type ScreenshotResult,
  type WindowInfo,
} from "../types.js";
import { HandsEngine } from "./batch.js";
import {
  findBestItem,
  findItemBelow,
  findItemNear,
  isItemNearBottom,
  type MatchOptions,
  type ObserveItem,
} from "./matcher.js";
import { SafetyPolicyEngine } from "../safety/policy.js";
import { TelemetryStore } from "../sidecar/telemetry.js";

export interface ScriptRunOptions {
  code: string;
  reset?: boolean;
  timeout_ms?: number;
  max_ops?: number;
  show_hud?: boolean;
  restore_focus?: boolean;
  restore_cursor?: boolean;
  reset_emergency_stop?: boolean;
}

export interface ScriptRunResult {
  ok: boolean;
  duration_ms: number;
  ops: number;
  value?: unknown;
  logs: string[];
  screenshot?: ScreenshotResult;
  error?: { code: string; message: string };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Codex `cua_repl`-inspired persistent JavaScript sandbox (`hands_script`).
 * Runs inside a restricted `node:vm` context (no `process`, `fs`, `require`, `fetch`,
 * or `eval`/`new Function` codegen) so the model can write stateful async JS with loops
 * and conditionals while every desktop action remains guarded by SafetyPolicyEngine,
 * HUD glow, and Esc emergency stop.
 */
export class HandsScriptRunner {
  private persistentState: Record<string, unknown> = {};
  private activeHudBounds: Rect | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly driver: IDriverClient,
    private readonly engine: HandsEngine,
    private readonly safety: SafetyPolicyEngine,
    private readonly telemetry: TelemetryStore = new TelemetryStore()
  ) {}

  public resetState(): void {
    this.persistentState = {};
    this.activeHudBounds = undefined;
  }

  public run(options: ScriptRunOptions): Promise<ScriptRunResult> {
    const next = this.queue.then(() => this.runExclusive(options));
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async runExclusive(options: ScriptRunOptions): Promise<ScriptRunResult> {
    const start = Date.now();
    const timeoutMs = Math.max(1000, Math.min(120_000, options.timeout_ms ?? 30_000));
    const maxOps = Math.max(1, Math.min(200, options.max_ops ?? 80));
    const showHud = options.show_hud ?? true;

    if (options.reset) {
      this.resetState();
    }
    if (options.reset_emergency_stop) {
      await this.driver.call("reset_stop").catch(() => undefined);
      this.telemetry.setEmergencyStop(false, "Reset by hands_script");
    }

    let savedFocus: FocusState | null = null;
    if (options.restore_focus || options.restore_cursor) {
      savedFocus = await this.driver
        .call<FocusState>("capture_focus_state")
        .catch(() => null);
    }

    const logs: string[] = [];
    let ops = 0;
    let timedOut = false;
    let lastScreenshot: ScreenshotResult | undefined;
    let activeApp: string | undefined;
    let activeWindowId: number | undefined;

    this.telemetry.setActive(true, "hands_script starting");

    const guardOp = async (label: string, allowMouseYield = true) => {
      if (this.telemetry.isEmergencyStopRequested()) {
        throw new HandsError({
          code: "emergency_stop",
          message: "Emergency stop engaged from Hands Live Console.",
          retryable: false,
        });
      }
      if (timedOut) {
        throw new HandsError({
          code: "timeout",
          message: `hands_script exceeded timeout of ${timeoutMs}ms`,
          retryable: true,
        });
      }
      ops += 1;
      if (ops > maxOps) {
        throw new HandsError({
          code: "policy_blocked",
          message: `hands_script exceeded max_ops limit (${maxOps}) — aborted to prevent runaway loop.`,
          retryable: false,
        });
      }
      this.telemetry.setActive(true, `Script #${ops}: ${label}`);
      if (showHud) {
        await this.driver
          .call("hud_show", {
            bounds: this.activeHudBounds,
            status: `Script #${ops}: ${label} · Esc to stop`,
            state: label.startsWith("wait") ? "waiting" : "working",
            allow_mouse_yield: allowMouseYield,
          })
          .catch(() => undefined);
      }
    };

    const allowMouseYieldFor = async (
      opts?: { prefer_background?: boolean; app?: string; window_id?: number; ref?: string },
      kind: "mouse" | "type" | "key" = "mouse"
    ) => {
      if (opts?.prefer_background === false) return true;
      const targetApp = opts?.app ?? activeApp;
      const targetWin = opts?.window_id ?? activeWindowId;
      if (!opts?.ref && !targetApp && targetWin === undefined) return true;
      return !(await this.engine.willUseBackgroundPid(
        true,
        { app: targetApp, window_id: targetWin },
        kind
      ));
    };

    const normalizeClickArg = (
      target: string | Record<string, unknown>,
      overrides?: Record<string, unknown>
    ): Record<string, unknown> => {
      if (typeof target === "string") {
        if (target.startsWith("@")) {
          return { ref: target, ...overrides };
        }
        return { ocr_text: target, ...overrides };
      }
      const mapped = { ...target } as Record<string, unknown>;
      if (typeof mapped.ocr === "string" && !mapped.ocr_text) {
        mapped.ocr_text = mapped.ocr;
      }
      return { ...mapped, ...overrides };
    };

    const handsApi = {
      windows: async (app?: string): Promise<WindowInfo[]> => {
        await guardOp(`windows(${app ?? ""})`, false);
        const res = await this.driver.call<ListWindowsResult>("list_windows", {
          app,
          include_minimized: true,
        });
        return res.windows;
      },

      focus: async (
        target: string | { app?: string; pid?: number; window_id?: number; launch?: boolean }
      ): Promise<FocusAppResult> => {
        const params = typeof target === "string" ? { app: target, launch: true } : target;
        this.engine.assertCanMutate("focus");
        this.engine.assertAppAllowedWithRuntime(params.app);
        await guardOp(`focus(${params.app ?? params.window_id ?? ""})`, true);
        const res = await this.driver.call<FocusAppResult>("focus_app", {
          app: params.app,
          pid: params.pid,
          window_id: params.window_id,
          launch: params.launch ?? true,
        });
        if (res.bounds) this.activeHudBounds = res.bounds;
        if (res.app) activeApp = res.app;
        if (typeof res.window_id === "number" && res.window_id > 0) activeWindowId = res.window_id;
        return res;
      },

      observe: async (
        target?:
          | string
          | {
              app?: string;
              window_id?: number;
              mode?: ObserveMode;
              include_ocr?: boolean;
              min_ax_nodes?: number;
            }
      ) => {
        const params =
          typeof target === "string" ? { app: target } : (target ?? {});
        await guardOp(`observe(${params.app ?? ""})`, false);
        const res = await this.engine.observe(params);
        if (res.window_bounds) this.activeHudBounds = res.window_bounds;
        if (res.app) activeApp = res.app;
        if (typeof res.window_id === "number" && res.window_id > 0) activeWindowId = res.window_id;
        const rawLines = res.compact.split("\n");
        const cleanLines: string[] = [];
        const seenText = new Set<string>();
        for (const n of res.nodes) {
          const t = (n.label || n.value || "").trim();
          if (t && !seenText.has(t)) {
            seenText.add(t);
            cleanLines.push(t);
          }
        }
        const items: ObserveItem[] = res.nodes.map((n) => {
          const x = Math.round(n.bounds.x);
          const y = Math.round(n.bounds.y);
          const width = Math.round(n.bounds.width);
          const height = Math.round(n.bounds.height);
          return {
            ref: n.ref,
            role: n.role,
            label: n.label,
            value: n.value ?? null,
            bounds: { x, y, width, height },
            center: { x: Math.round(x + width / 2), y: Math.round(y + height / 2) },
          };
        });
        const winBounds = res.window_bounds ?? this.activeHudBounds;
        return {
          __hands_observe: true,
          snapshot_id: res.snapshot_id,
          strategy: res.strategy,
          app: res.app,
          window_id: res.window_id,
          window_title: res.window_title,
          window_bounds: winBounds,
          ax_count: res.ax_count,
          ocr_count: res.ocr_count,
          lines: cleanLines,
          items,
          text: res.compact,
          find: (needle: string | RegExp, opts?: MatchOptions): string | null => {
            const hit = findBestItem(items, needle, opts);
            if (hit) return hit.ref;
            if (typeof needle === "string") {
              const low = needle.toLowerCase();
              const line = rawLines.find(
                (l) => (l.startsWith("@e") || l.startsWith("@m")) && l.toLowerCase().includes(low)
              );
              return line ? (line.split(" ")[0] ?? null) : null;
            }
            return null;
          },
          findItem: (needle: string | RegExp, opts?: MatchOptions): ObserveItem | null =>
            findBestItem(items, needle, opts),
          findBelow: (
            anchor: string | RegExp | ObserveItem,
            needle: string | RegExp,
            opts?: MatchOptions & { maxDy?: number; maxDx?: number }
          ): ObserveItem | null => findItemBelow(items, anchor, needle, opts),
          findNear: (
            anchor: string | RegExp | ObserveItem,
            needle: string | RegExp,
            opts?: MatchOptions & { maxDist?: number }
          ): ObserveItem | null => findItemNear(items, anchor, needle, opts),
          isNearBottom: (refOrItem: string | ObserveItem, marginRatio = 0.16): boolean =>
            isItemNearBottom(items, refOrItem, winBounds, marginRatio),
          includes: (needle: string): boolean =>
            res.compact.toLowerCase().includes(needle.toLowerCase()),
        };
      },

      screenshot: async (
        target?:
          | string
          | {
              app?: string;
              window_id?: number;
              annotate?: boolean;
              max_width?: number;
              format?: "png" | "jpeg";
            }
      ) => {
        const params =
          typeof target === "string" ? { app: target } : (target ?? {});
        await guardOp(`screenshot(${params.app ?? ""})`, false);
        const { shot, snapshot_id } = await this.engine.takeScreenshot(params);
        lastScreenshot = shot;
        return {
          width: shot.width,
          height: shot.height,
          snapshot_id,
          marks: shot.marks ?? [],
        };
      },

      click: async (target: string | Record<string, unknown>) => {
        const p = normalizeClickArg(target);
        if (!p.ref && !p.app && activeApp) p.app = activeApp;
        if (!p.ref && p.window_id === undefined && activeWindowId !== undefined) p.window_id = activeWindowId;
        await guardOp(
          `click(${String(p.ref ?? p.ocr_text ?? p.label ?? `${p.x},${p.y}`)})`,
          await allowMouseYieldFor(p as { prefer_background?: boolean; app?: string; window_id?: number; ref?: string })
        );
        return this.engine.clickTarget(p);
      },

      doubleClick: async (target: string | Record<string, unknown>) => {
        const p = normalizeClickArg(target, { click_count: 2 });
        if (!p.ref && !p.app && activeApp) p.app = activeApp;
        if (!p.ref && p.window_id === undefined && activeWindowId !== undefined) p.window_id = activeWindowId;
        await guardOp(
          `doubleClick(${String(p.ref ?? p.ocr_text ?? p.label ?? `${p.x},${p.y}`)})`,
          await allowMouseYieldFor(p as { prefer_background?: boolean; app?: string; window_id?: number; ref?: string })
        );
        return this.engine.clickTarget(p);
      },

      rightClick: async (target: string | Record<string, unknown>) => {
        const p = normalizeClickArg(target, { button: "right" });
        if (!p.ref && !p.app && activeApp) p.app = activeApp;
        if (!p.ref && p.window_id === undefined && activeWindowId !== undefined) p.window_id = activeWindowId;
        await guardOp(
          `rightClick(${String(p.ref ?? p.ocr_text ?? p.label ?? `${p.x},${p.y}`)})`,
          await allowMouseYieldFor(p as { prefer_background?: boolean; app?: string; window_id?: number; ref?: string })
        );
        return this.engine.clickTarget(p);
      },

      type: async (
        text: string,
        target?: string | Record<string, unknown>
      ) => {
        const extra: Record<string, unknown> =
          typeof target === "string"
            ? { ref: target }
            : { ...(target ?? {}) };
        if (!extra.ref && !extra.app && activeApp) extra.app = activeApp;
        if (!extra.ref && extra.window_id === undefined && activeWindowId !== undefined) {
          extra.window_id = activeWindowId;
        }
        await guardOp(
          `type(${text.length} chars)`,
          await allowMouseYieldFor(extra as { prefer_background?: boolean; app?: string; window_id?: number; ref?: string })
        );
        return this.engine.typeText({ text, ...extra });
      },

      key: async (
        keyOrChord: string | string[],
        opts?: {
          app?: string;
          window_id?: number;
          modifiers?: string[];
          repeat?: number;
          delay_ms?: number;
          prefer_background?: boolean;
        }
      ) => {
        const isChord = Array.isArray(keyOrChord);
        const desc = isChord ? keyOrChord.join("+") : keyOrChord;
        const rep = opts?.repeat ?? 1;
        const resolvedApp = opts?.app ?? activeApp;
        const resolvedWin = opts?.window_id ?? activeWindowId;
        await guardOp(
          `key(${desc}${rep > 1 ? ` x${rep}` : ""})`,
          await allowMouseYieldFor({
            prefer_background: opts?.prefer_background,
            app: resolvedApp,
            window_id: resolvedWin,
          })
        );
        return this.engine.pressKeyOrChord({
          app: resolvedApp,
          window_id: resolvedWin,
          key: isChord ? undefined : keyOrChord,
          keys: isChord ? keyOrChord : undefined,
          modifiers: opts?.modifiers,
          repeat: opts?.repeat,
          delay_ms: opts?.delay_ms,
          prefer_background: opts?.prefer_background,
        });
      },

      scroll: async (
        x: number,
        y: number,
        deltaY = -120,
        opts?: {
          app?: string;
          window_id?: number;
          delta_x?: number;
          repeat?: number;
          delay_ms?: number;
          prefer_background?: boolean;
        }
      ) => {
        const rep = opts?.repeat ?? 1;
        const resolvedApp = opts?.app ?? activeApp;
        const resolvedWin = opts?.window_id ?? activeWindowId;
        await guardOp(
          `scroll(${deltaY}${rep > 1 ? ` x${rep}` : ""})`,
          await allowMouseYieldFor({
            prefer_background: opts?.prefer_background,
            app: resolvedApp,
            window_id: resolvedWin,
          })
        );
        return this.engine.scrollTarget({
          app: resolvedApp,
          window_id: resolvedWin,
          x,
          y,
          delta_x: opts?.delta_x ?? 0,
          delta_y: deltaY,
          repeat: rep,
          delay_ms: opts?.delay_ms ?? 35,
          prefer_background: opts?.prefer_background,
        });
      },

      drag: async (
        x1: number,
        y1: number,
        x2: number,
        y2: number,
        durationMs = 250,
        opts?: { app?: string; window_id?: number; prefer_background?: boolean }
      ) => {
        const resolvedApp = opts?.app ?? activeApp;
        const resolvedWin = opts?.window_id ?? activeWindowId;
        await guardOp(
          "drag",
          await allowMouseYieldFor({
            prefer_background: opts?.prefer_background,
            app: resolvedApp,
            window_id: resolvedWin,
          })
        );
        return this.engine.dragTarget({
          app: resolvedApp,
          window_id: resolvedWin,
          x1,
          y1,
          x2,
          y2,
          duration_ms: durationMs,
          prefer_background: opts?.prefer_background,
        });
      },

      wait: async (ms: number) => {
        const clamped = Math.min(30_000, Math.max(0, ms));
        await guardOp(`wait(${clamped}ms)`, false);
        await sleep(clamped);
      },

      waitFor: async (opts: {
        app?: string;
        window_id?: number;
        label?: string;
        role?: string;
        ocr_text?: string;
        timeout_ms?: number;
        poll_ms?: number;
      }) => {
        await guardOp(`waitFor(${opts.ocr_text ?? opts.label ?? opts.role ?? "UI"})`, false);
        return this.engine.waitFor(opts);
      },
    };

    const sandbox = {
      hands: handsApi,
      state: this.persistentState,
      log: (...args: unknown[]) => {
        const line = args
          .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
          .join(" ");
        logs.push(line.slice(0, 400));
        if (logs.length > 40) logs.shift();
      },
    };

    const context = vm.createContext(sandbox, {
      name: "antigravity-hands-script",
      codeGeneration: { strings: false, wasm: false },
    });

    const wrappedSource = `(async () => {\n"use strict";\n${options.code}\n})()`;

    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      const script = new vm.Script(wrappedSource, { filename: "hands_script.js" });
      const execPromise = script.runInContext(context, {
        timeout: Math.min(timeoutMs, 10_000),
      }) as Promise<unknown>;

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          reject(
            new HandsError({
              code: "timeout",
              message: `hands_script timed out after ${timeoutMs}ms`,
              retryable: true,
            })
          );
        }, timeoutMs);
      });

      const value = await Promise.race([execPromise, timeoutPromise]);
      const durationMs = Date.now() - start;
      this.telemetry.recordEvent({
        tool: "hands_script",
        mode: "script",
        summary: `Completed ${ops} ops`,
        duration_ms: durationMs,
        ok: true,
        increment_scripts: true,
      });
      return {
        ok: true,
        duration_ms: durationMs,
        ops,
        value,
        logs,
        screenshot: lastScreenshot,
      };
    } catch (err) {
      const payload =
        err instanceof HandsError
          ? { code: String(err.code), message: err.message }
          : {
              code: "script_error",
              message: err instanceof Error ? err.message : String(err),
            };
      const durationMs = Date.now() - start;
      const isPolicy =
        payload.code === "policy_blocked" || payload.code === "secure_field_refused";
      this.telemetry.recordEvent({
        tool: "hands_script",
        mode: isPolicy ? "blocked" : payload.code === "emergency_stop" ? "system" : "script",
        summary: `${payload.code}: ${payload.message.slice(0, 140)}`,
        duration_ms: durationMs,
        ok: false,
        error_code: payload.code,
        increment_scripts: true,
      });
      return {
        ok: false,
        duration_ms: durationMs,
        ops,
        logs,
        screenshot: lastScreenshot,
        error: payload,
      };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      this.telemetry.setActive(false);
      if (showHud) {
        await this.driver.call("hud_hide").catch(() => undefined);
      }
      if (savedFocus && (options.restore_focus || options.restore_cursor)) {
        await this.driver
          .call("restore_focus_state", {
            pid: options.restore_focus ? savedFocus.pid : undefined,
            app: options.restore_focus ? savedFocus.app : undefined,
            cursor: options.restore_cursor ? savedFocus.cursor : undefined,
          })
          .catch(() => undefined);
      }
    }
  }
}

function sanitizeScriptValueForOutput(val: unknown): unknown {
  if (val === null || val === undefined || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(sanitizeScriptValueForOutput);

  const obj = val as Record<string, unknown>;
  // Prevent nested observe objects (e.g. `{ p30: obs30, p31: obs31 }`) from dumping redundant
  // multi-KB `text` + `items` + `lines` blobs and spilling agy output to output.txt.
  if (obj.__hands_observe === true) {
    return {
      snapshot_id: obj.snapshot_id,
      app: obj.app,
      window_id: obj.window_id,
      window_title: obj.window_title,
      strategy: obj.strategy,
      lines: Array.isArray(obj.lines) ? obj.lines.slice(0, 60) : [],
    };
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = sanitizeScriptValueForOutput(v);
  }
  return out;
}

const MAX_SCRIPT_OUTPUT_CHARS = 5600;

export function formatScriptResultCompact(res: ScriptRunResult): string {
  const header = `script: ${res.ok ? "OK" : "FAILED"} (${res.ops} ops, ${res.duration_ms}ms)`;
  const parts: string[] = [header];

  if (res.logs.length > 0) {
    parts.push(`[LOGS]\n${res.logs.join("\n")}`);
  }

  if (!res.ok && res.error) {
    parts.push(`[ERROR] ${res.error.code}: ${res.error.message}`);
  } else if (res.value !== undefined) {
    if (
      typeof res.value === "object" &&
      res.value !== null &&
      (res.value as Record<string, unknown>).__hands_observe === true
    ) {
      const obs = res.value as {
        strategy?: string;
        ax_count?: number;
        ocr_count?: number;
        text: string;
      };
      parts.push(
        `[RETURN]\n${obs.strategy ? `strategy: ${obs.strategy} (ax=${obs.ax_count ?? 0}, ocr=${obs.ocr_count ?? 0})\n` : ""}${obs.text}`
      );
    } else if (typeof res.value === "string") {
      parts.push(`[RETURN]\n${res.value}`);
    } else {
      parts.push(`[RETURN]\n${JSON.stringify(sanitizeScriptValueForOutput(res.value))}`);
    }
  }

  const joined = parts.join("\n");
  if (joined.length > MAX_SCRIPT_OUTPUT_CHARS) {
    return (
      joined.slice(0, MAX_SCRIPT_OUTPUT_CHARS) +
      `\n...(truncated ${joined.length - MAX_SCRIPT_OUTPUT_CHARS} chars; return obs.lines.slice(...) or specific fields for full detail)`
    );
  }
  return joined;
}
