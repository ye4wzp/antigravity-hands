import { types } from "node:util";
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

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (typeof val !== "object" || val === null || Array.isArray(val)) return false;
  if (
    types.isRegExp(val) ||
    types.isDate(val) ||
    types.isMap(val) ||
    types.isSet(val) ||
    types.isNativeError(val)
  ) {
    return false;
  }
  return true;
}

const MODIFIER_CHORD_PREFIX_RE = /^(cmd|command|meta|super|ctrl|control|alt|option|shift)\+/i;
const REF_TOKEN_RE = /^@[em]\d+$/i;

const ITEM_METADATA_KEYS = new Set(["ref", "role", "label", "name", "value", "bounds", "center", "snapshot_id"]);

function isObserveItemLike(val: unknown): val is ObserveItem {
  if (!isPlainObject(val)) return false;
  if (typeof val.ref !== "string" || !REF_TOKEN_RE.test(val.ref.trim())) return false;
  const hasCenter =
    isPlainObject(val.center) &&
    typeof val.center.x === "number" &&
    Number.isFinite(val.center.x) &&
    typeof val.center.y === "number" &&
    Number.isFinite(val.center.y);
  const hasBounds =
    isPlainObject(val.bounds) &&
    typeof val.bounds.x === "number" &&
    Number.isFinite(val.bounds.x) &&
    typeof val.bounds.y === "number" &&
    Number.isFinite(val.bounds.y);
  return hasCenter || hasBounds;
}

function extractObserveItemTarget(item: ObserveItem): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // Preserve extra caller option overrides when spreading `{ ...item, allow_destructive: true }`
  for (const [k, v] of Object.entries(item as unknown as Record<string, unknown>)) {
    if (!ITEM_METADATA_KEYS.has(k)) {
      out[k] = v;
    }
  }
  out.ref = item.ref.trim().toLowerCase();
  if (typeof item.snapshot_id === "string" && item.snapshot_id.length > 0) {
    out.snapshot_id = item.snapshot_id;
  }
  return out;
}

function parseChordString(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!MODIFIER_CHORD_PREFIX_RE.test(trimmed)) return null;
  const parts = trimmed
    .split("+")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parts.length >= 2 ? parts : null;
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
    _safety?: SafetyPolicyEngine,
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
    const abortController = new AbortController();
    let lastScreenshot: ScreenshotResult | undefined;
    let activeApp: string | undefined;
    let activePid: number | undefined;
    let activeWindowId: number | undefined;

    const assertNotTimedOut = () => {
      if (timedOut || abortController.signal.aborted) {
        throw new HandsError({
          code: "timeout",
          message: `hands_script exceeded timeout of ${timeoutMs}ms`,
          retryable: true,
        });
      }
    };

    this.telemetry.setActive(true, "hands_script starting");

    const guardOp = async (label: string, allowMouseYield = true) => {
      if (this.telemetry.isEmergencyStopRequested()) {
        throw new HandsError({
          code: "emergency_stop",
          message: "Emergency stop engaged from Hands Live Console.",
          retryable: false,
        });
      }
      assertNotTimedOut();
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
      assertNotTimedOut();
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

    const recordArgCoercion = (method: string, detail: string) => {
      this.telemetry.audit.record(
        {
          source: "script",
          tool: `hands.${method}`,
          mode: "script",
          app: activeApp,
          window_id: activeWindowId,
          ok: true,
          severity: "warn",
          anomalies: ["script_arg_coerced"],
          summary: `Auto-coerced non-canonical hands.${method} args (${detail})`,
        },
        { throttleKey: `coerced:${method}:${detail}`, throttleMs: 10_000 }
      );
    };

    const inheritTarget = (p: Record<string, unknown>): void => {
      if (p.ref) return;
      const appMatches = !p.app || (activeApp !== undefined && p.app === activeApp);
      if (!p.app && activeApp) p.app = activeApp;
      // Never leak previous app's window_id when the caller switched to a different app
      if (p.window_id === undefined && activeWindowId !== undefined && appMatches) {
        p.window_id = activeWindowId;
      }
      const winMatches =
        p.window_id === undefined ||
        (activeWindowId !== undefined && p.window_id === activeWindowId);
      if (p.pid === undefined && activePid !== undefined && appMatches && winMatches) {
        p.pid = activePid;
      }
    };

    const normalizeClickArg = (
      target: string | number | Record<string, unknown>,
      yOrOpts?: number | Record<string, unknown>,
      extraOpts?: Record<string, unknown>,
      overrides?: Record<string, unknown>
    ): Record<string, unknown> => {
      if (typeof target === "number" && typeof yOrOpts === "number") {
        return {
          ...(isPlainObject(extraOpts) ? extraOpts : {}),
          x: target,
          y: yOrOpts,
          ...overrides,
        };
      }
      if (typeof target === "string") {
        const extra = isPlainObject(yOrOpts) ? yOrOpts : {};
        if (target.startsWith("@")) {
          return { ...extra, ref: target, ...overrides };
        }
        return { ...extra, ocr_text: target, ...overrides };
      }
      if (target === null || target === undefined) {
        throw new HandsError({
          code: "element_not_found",
          message:
            "Target element not found: hands.click received null/undefined (e.g. obs.find() / obs.findItem() matched nothing on screen). Inspect obs.lines, scroll, or use hands.waitFor() before clicking.",
          retryable: true,
        });
      }
      if (!isPlainObject(target)) {
        throw new HandsError({
          code: "element_not_found",
          message:
            'hands.click requires a @ref, ObserveItem, OCR text, (x, y), or options object: hands.click("@e1", opts?) or hands.click({ x, y, ... }).',
          retryable: false,
        });
      }
      if (isObserveItemLike(target)) {
        return {
          ...extractObserveItemTarget(target),
          ...(isPlainObject(yOrOpts) ? yOrOpts : {}),
          ...overrides,
        };
      }
      const mapped = {
        ...target,
        ...(isPlainObject(yOrOpts) ? yOrOpts : {}),
      } as Record<string, unknown>;
      if (typeof mapped.ocr === "string" && !mapped.ocr_text) {
        mapped.ocr_text = mapped.ocr;
      }
      if (
        mapped.ref === null &&
        !mapped.ocr_text &&
        !mapped.label &&
        !mapped.role &&
        typeof mapped.x !== "number"
      ) {
        throw new HandsError({
          code: "element_not_found",
          message:
            "Target element not found: hands.click received { ref: null } (obs.find() / obs.findItem() matched nothing on screen). Inspect obs.lines, scroll, or use hands.waitFor() before clicking.",
          retryable: true,
        });
      }
      return { ...mapped, ...overrides };
    };

    const waitMsImpl = async (ms: number): Promise<void> => {
      const clamped = typeof ms === "number" && Number.isFinite(ms) ? Math.min(30_000, Math.max(0, ms)) : 0;
      await guardOp(`wait(${clamped}ms)`, false);
      if (clamped <= 0) return;
      await new Promise<void>((resolve) => {
        if (abortController.signal.aborted) {
          resolve();
          return;
        }
        const onAbort = () => {
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(() => {
          abortController.signal.removeEventListener("abort", onAbort);
          resolve();
        }, clamped);
        abortController.signal.addEventListener("abort", onAbort, { once: true });
      });
      assertNotTimedOut();
    };

    const handsApi = {
      windows: async (
        appOrOpts?: string | { app?: string; include_minimized?: boolean }
      ): Promise<WindowInfo[]> => {
        const params =
          typeof appOrOpts === "string"
            ? { app: appOrOpts, include_minimized: true }
            : isPlainObject(appOrOpts)
              ? {
                  app: typeof appOrOpts.app === "string" ? appOrOpts.app : undefined,
                  include_minimized: appOrOpts.include_minimized !== false,
                }
              : { app: undefined, include_minimized: true };
        await guardOp(`windows(${params.app ?? ""})`, false);
        const res = await this.driver.call<ListWindowsResult>("list_windows", params);
        return res.windows;
      },

      focus: async (
        target: string | { app?: string; pid?: number; window_id?: number; launch?: boolean },
        extraOpts?: { pid?: number; window_id?: number; launch?: boolean }
      ): Promise<FocusAppResult> => {
        const params: { app?: string; pid?: number; window_id?: number; launch?: boolean } =
          typeof target === "string"
            ? { app: target, launch: true, ...(isPlainObject(extraOpts) ? extraOpts : {}) }
            : {
                ...(isPlainObject(target) ? target : {}),
                ...(isPlainObject(extraOpts) ? extraOpts : {}),
              };
        this.engine.assertCanMutate("focus");
        this.engine.assertAppAllowedWithRuntime(params.app);
        await guardOp(`focus(${params.app ?? params.window_id ?? params.pid ?? ""})`, true);
        const res = await this.driver.call<FocusAppResult>("focus_app", {
          app: params.app,
          pid: params.pid,
          window_id: params.window_id,
          launch: params.launch ?? true,
        });
        if (res.bounds) this.activeHudBounds = res.bounds;
        if (res.app && res.app !== activeApp) {
          activePid = undefined;
          activeWindowId = undefined;
        }
        if (res.app) activeApp = res.app;
        if (typeof res.pid === "number" && res.pid > 0) activePid = res.pid;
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
              max_depth?: number;
              max_nodes?: number;
              languages?: string[];
            },
        extraOpts?: {
          window_id?: number;
          mode?: ObserveMode;
          include_ocr?: boolean;
          min_ax_nodes?: number;
          max_depth?: number;
          max_nodes?: number;
          languages?: string[];
        }
      ) => {
        const params =
          typeof target === "string"
            ? { app: target, ...(isPlainObject(extraOpts) ? extraOpts : {}) }
            : {
                ...(isPlainObject(target) ? target : {}),
                ...(isPlainObject(extraOpts) ? extraOpts : {}),
              };
        if (!params.app && activeApp) params.app = activeApp;
        if (params.window_id === undefined && activeWindowId !== undefined && (!params.app || params.app === activeApp)) {
          params.window_id = activeWindowId;
        }
        await guardOp(`observe(${params.app ?? ""})`, false);
        const res = await this.engine.observe(params);
        if (res.window_bounds) this.activeHudBounds = res.window_bounds;
        if (res.app && res.app !== activeApp) {
          activePid = undefined;
          activeWindowId = undefined;
        }
        if (
          typeof res.window_id === "number" &&
          res.window_id > 0 &&
          activeWindowId !== undefined &&
          res.window_id !== activeWindowId
        ) {
          activePid = undefined;
        }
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
          const item: ObserveItem = {
            ref: n.ref,
            role: n.role,
            label: n.label,
            value: n.value ?? null,
            bounds: { x, y, width, height },
            center: { x: Math.round(x + width / 2), y: Math.round(y + height / 2) },
          };
          // Expose `name` (alias of `label`) and `snapshot_id` non-enumerably so scripts
          // can read `it.name` or pass `it` straight into `hands.click(it)` / `hands.type(it, ...)`
          // without duplicating fields in compact JSON output.
          Object.defineProperties(item, {
            name: { value: n.label, enumerable: false, configurable: true },
            snapshot_id: { value: res.snapshot_id, enumerable: false, configurable: true },
          });
          return item;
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
            const hasStrictOpts = Boolean(
              opts?.role || opts?.exclude || opts?.maxLength !== undefined || opts?.fuzzy === false
            );
            if (typeof needle === "string" && needle.trim().length > 0 && !hasStrictOpts) {
              const low = needle.trim().toLowerCase();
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
            },
        extraOpts?: {
          window_id?: number;
          annotate?: boolean;
          max_width?: number;
          format?: "png" | "jpeg";
        }
      ) => {
        const params =
          typeof target === "string"
            ? { app: target, ...(isPlainObject(extraOpts) ? extraOpts : {}) }
            : {
                ...(isPlainObject(target) ? target : {}),
                ...(isPlainObject(extraOpts) ? extraOpts : {}),
              };
        if (!params.app && activeApp) params.app = activeApp;
        if (params.window_id === undefined && activeWindowId !== undefined && (!params.app || params.app === activeApp)) {
          params.window_id = activeWindowId;
        }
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

      click: async (
        target: string | number | Record<string, unknown>,
        yOrOpts?: number | Record<string, unknown>,
        extraOpts?: Record<string, unknown>
      ) => {
        const p = normalizeClickArg(target, yOrOpts, extraOpts);
        inheritTarget(p);
        await guardOp(
          `click(${String(p.ref ?? p.ocr_text ?? p.label ?? `${p.x},${p.y}`)})`,
          await allowMouseYieldFor(p as { prefer_background?: boolean; app?: string; window_id?: number; ref?: string })
        );
        return this.engine.clickTarget(p);
      },

      doubleClick: async (
        target: string | number | Record<string, unknown>,
        yOrOpts?: number | Record<string, unknown>,
        extraOpts?: Record<string, unknown>
      ) => {
        const p = normalizeClickArg(target, yOrOpts, extraOpts, { click_count: 2 });
        inheritTarget(p);
        await guardOp(
          `doubleClick(${String(p.ref ?? p.ocr_text ?? p.label ?? `${p.x},${p.y}`)})`,
          await allowMouseYieldFor(p as { prefer_background?: boolean; app?: string; window_id?: number; ref?: string })
        );
        return this.engine.clickTarget(p);
      },

      rightClick: async (
        target: string | number | Record<string, unknown>,
        yOrOpts?: number | Record<string, unknown>,
        extraOpts?: Record<string, unknown>
      ) => {
        const p = normalizeClickArg(target, yOrOpts, extraOpts, { button: "right" });
        inheritTarget(p);
        await guardOp(
          `rightClick(${String(p.ref ?? p.ocr_text ?? p.label ?? `${p.x},${p.y}`)})`,
          await allowMouseYieldFor(p as { prefer_background?: boolean; app?: string; window_id?: number; ref?: string })
        );
        return this.engine.clickTarget(p);
      },

      type: async (
        textOrOpts: string | Record<string, unknown> | null,
        target?: string | Record<string, unknown> | null,
        extraOpts?: Record<string, unknown>
      ) => {
        if (textOrOpts === null && typeof target === "string") {
          throw new HandsError({
            code: "element_not_found",
            message:
              "Target element not found: hands.type received null target (obs.find() / obs.findItem() matched nothing on screen). Inspect obs.lines, scroll, or use hands.waitFor() first.",
            retryable: true,
          });
        }
        if (typeof textOrOpts === "string" && target === null) {
          throw new HandsError({
            code: "element_not_found",
            message:
              "Target element not found: hands.type received null target (obs.find() / obs.findItem() matched nothing on screen). Inspect obs.lines, scroll, or use hands.waitFor() first.",
            retryable: true,
          });
        }
        let text: unknown;
        let extra: Record<string, unknown>;
        const tailOpts = isPlainObject(extraOpts) ? extraOpts : {};
        if (isObserveItemLike(textOrOpts) && typeof target === "string") {
          recordArgCoercion("type", "reversed (item, text)");
          text = target;
          extra = { ...tailOpts, ...extractObserveItemTarget(textOrOpts) };
        } else if (isPlainObject(textOrOpts)) {
          if (target === null) {
            throw new HandsError({
              code: "element_not_found",
              message:
                "Target element not found: hands.type received null target (obs.find() / obs.findItem() matched nothing on screen).",
              retryable: true,
            });
          }
          // Documented official object-form overload — no script_arg_coerced warning noise
          const targetObj =
            typeof target === "string"
              ? { ref: target }
              : isObserveItemLike(target)
                ? extractObserveItemTarget(target)
                : isPlainObject(target)
                  ? target
                  : {};
          extra = { ...textOrOpts, ...targetObj, ...tailOpts };
          text = extra.text;
        } else if (
          typeof textOrOpts === "string" &&
          REF_TOKEN_RE.test(textOrOpts.trim()) &&
          typeof target === "string" &&
          !REF_TOKEN_RE.test(target.trim())
        ) {
          recordArgCoercion("type", "reversed (ref, text)");
          text = target;
          extra = { ...tailOpts, ref: textOrOpts.trim() };
        } else {
          text = textOrOpts;
          extra =
            typeof target === "string"
              ? { ...tailOpts, ref: target }
              : isObserveItemLike(target)
                ? { ...tailOpts, ...extractObserveItemTarget(target) }
                : isPlainObject(target)
                  ? { ...target, ...tailOpts }
                  : { ...tailOpts };
        }
        if ("ref" in extra && extra.ref === null && !extra.label && !extra.role) {
          throw new HandsError({
            code: "element_not_found",
            message:
              "Target element not found: hands.type received { ref: null } (obs.find() / obs.findItem() matched nothing on screen).",
            retryable: true,
          });
        }
        if (typeof text !== "string") {
          throw new HandsError({
            code: "internal_error",
            message:
              'hands.type requires a string text: hands.type("text", refOrItemOrOpts?) or hands.type({ text: "...", ... }).',
            retryable: false,
          });
        }
        inheritTarget(extra);
        await guardOp(
          `type(${text.length} chars)`,
          await allowMouseYieldFor(
            extra as { prefer_background?: boolean; app?: string; window_id?: number; ref?: string },
            "type"
          )
        );
        return this.engine.typeText({ ...extra, text });
      },

      key: async (
        keyOrChordOrOpts:
          | string
          | string[]
          | {
              key?: string;
              keys?: string[];
              app?: string;
              pid?: number;
              window_id?: number;
              modifiers?: string[];
              repeat?: number;
              delay_ms?: number;
              prefer_background?: boolean;
            },
        opts?: {
          app?: string;
          pid?: number;
          window_id?: number;
          modifiers?: string[];
          repeat?: number;
          delay_ms?: number;
          prefer_background?: boolean;
        }
      ) => {
        let key: string | undefined;
        let keys: string[] | undefined;
        let mergedOpts: Record<string, unknown>;

        if (isPlainObject(keyOrChordOrOpts)) {
          // Documented official object-form overload — no script_arg_coerced warning noise
          mergedOpts = { ...keyOrChordOrOpts, ...(isPlainObject(opts) ? opts : {}) };
          if (Array.isArray(mergedOpts.keys)) {
            keys = Array.from(mergedOpts.keys).filter(
              (k): k is string => typeof k === "string" && k.trim().length > 0
            );
          }
          const hasExplicitModifiers =
            Array.isArray(mergedOpts.modifiers) && mergedOpts.modifiers.length > 0;
          if ((!keys || keys.length === 0) && typeof mergedOpts.key === "string" && mergedOpts.key.trim().length > 0) {
            const chord = !hasExplicitModifiers ? parseChordString(mergedOpts.key) : null;
            if (chord) {
              keys = chord;
            } else {
              key = mergedOpts.key;
            }
          }
        } else if (Array.isArray(keyOrChordOrOpts)) {
          mergedOpts = isPlainObject(opts) ? { ...opts } : {};
          keys = Array.from(keyOrChordOrOpts).filter(
            (k): k is string => typeof k === "string" && k.trim().length > 0
          );
        } else if (typeof keyOrChordOrOpts === "string" && keyOrChordOrOpts.trim().length > 0) {
          mergedOpts = isPlainObject(opts) ? { ...opts } : {};
          const hasExplicitModifiers =
            Array.isArray(mergedOpts.modifiers) && mergedOpts.modifiers.length > 0;
          const chord = !hasExplicitModifiers ? parseChordString(keyOrChordOrOpts) : null;
          if (chord) {
            keys = chord;
          } else {
            key = keyOrChordOrOpts;
          }
        } else {
          throw new HandsError({
            code: "internal_error",
            message:
              'hands.key requires a key string or keys array: hands.key("enter", opts?), hands.key(["cmd", "t"], opts?), or hands.key({ key | keys, ... }).',
            retryable: false,
          });
        }

        if ((!keys || keys.length === 0) && !key) {
          throw new HandsError({
            code: "internal_error",
            message:
              'hands.key requires a non-empty `key` or `keys` array: hands.key("enter", opts?) or hands.key({ keys: ["cmd", "t"], ... }).',
            retryable: false,
          });
        }

        const desc = keys && keys.length > 0 ? keys.join("+") : (key ?? "");
        const rep = typeof mergedOpts.repeat === "number" ? mergedOpts.repeat : 1;
        const resolvedApp =
          typeof mergedOpts.app === "string" ? mergedOpts.app : activeApp;
        const resolvedWin =
          typeof mergedOpts.window_id === "number"
            ? mergedOpts.window_id
            : (!resolvedApp || resolvedApp === activeApp)
              ? activeWindowId
              : undefined;
        const resolvedPid =
          typeof mergedOpts.pid === "number"
            ? mergedOpts.pid
            : activePid !== undefined &&
                (!resolvedApp || resolvedApp === activeApp) &&
                (resolvedWin === undefined || resolvedWin === activeWindowId)
              ? activePid
              : undefined;
        const preferBackground =
          typeof mergedOpts.prefer_background === "boolean"
            ? mergedOpts.prefer_background
            : undefined;
        await guardOp(
          `key(${desc}${rep > 1 ? ` x${rep}` : ""})`,
          await allowMouseYieldFor(
            {
              prefer_background: preferBackground,
              app: resolvedApp,
              window_id: resolvedWin,
            },
            "key"
          )
        );
        return this.engine.pressKeyOrChord({
          app: resolvedApp,
          pid: resolvedPid,
          window_id: resolvedWin,
          key: keys && keys.length > 0 ? undefined : key,
          keys: keys && keys.length > 0 ? keys : undefined,
          modifiers: Array.isArray(mergedOpts.modifiers)
            ? Array.from(mergedOpts.modifiers).filter((m): m is string => typeof m === "string")
            : undefined,
          repeat: typeof mergedOpts.repeat === "number" ? mergedOpts.repeat : undefined,
          delay_ms: typeof mergedOpts.delay_ms === "number" ? mergedOpts.delay_ms : undefined,
          prefer_background: preferBackground,
        });
      },

      scroll: async (
        xOrOpts:
          | number
          | {
              x: number;
              y: number;
              delta_x?: number;
              delta_y?: number;
              direction?: "up" | "down" | "left" | "right";
              amount?: number;
              app?: string;
              pid?: number;
              window_id?: number;
              repeat?: number;
              delay_ms?: number;
              prefer_background?: boolean;
            },
        yArg?: number | Record<string, unknown>,
        deltaYOrOpts?:
          | number
          | {
              delta_x?: number;
              delta_y?: number;
              direction?: "up" | "down" | "left" | "right";
              amount?: number;
              app?: string;
              pid?: number;
              window_id?: number;
              repeat?: number;
              delay_ms?: number;
              prefer_background?: boolean;
            },
        opts?: {
          app?: string;
          pid?: number;
          window_id?: number;
          delta_x?: number;
          delta_y?: number;
          direction?: "up" | "down" | "left" | "right";
          amount?: number;
          repeat?: number;
          delay_ms?: number;
          prefer_background?: boolean;
        }
      ) => {
        let merged: Record<string, unknown>;
        let x: unknown;
        let y: unknown;
        let explicitDeltaY: unknown;

        if (isPlainObject(xOrOpts)) {
          // Documented official object-form overload — no script_arg_coerced warning noise
          merged = { ...xOrOpts, ...(isPlainObject(yArg) ? yArg : {}) };
          x = merged.x;
          y = merged.y;
          explicitDeltaY = merged.delta_y;
        } else if (isPlainObject(deltaYOrOpts)) {
          // Documented 3-arg (x, y, opts) overload
          merged = { ...deltaYOrOpts, ...(isPlainObject(opts) ? opts : {}) };
          x = xOrOpts;
          y = yArg;
          explicitDeltaY = merged.delta_y;
        } else {
          merged = isPlainObject(opts) ? { ...opts } : {};
          x = xOrOpts;
          y = yArg;
          explicitDeltaY = deltaYOrOpts !== undefined ? deltaYOrOpts : merged.delta_y;
        }

        if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
          throw new HandsError({
            code: "internal_error",
            message:
              "hands.scroll requires numeric x and y: hands.scroll(x, y, deltaY?, opts?) or hands.scroll({ x, y, delta_y?, repeat?, ... }).",
            retryable: false,
          });
        }

        let deltaX = typeof merged.delta_x === "number" && Number.isFinite(merged.delta_x) ? merged.delta_x : 0;
        let deltaY =
          typeof explicitDeltaY === "number" && Number.isFinite(explicitDeltaY)
            ? explicitDeltaY
            : undefined;
        let rep =
          typeof merged.repeat === "number" && Number.isFinite(merged.repeat)
            ? merged.repeat
            : undefined;

        if (deltaY === undefined && typeof merged.direction === "string") {
          const dir = merged.direction.toLowerCase();
          const rawAmount =
            typeof merged.amount === "number" && Number.isFinite(merged.amount) && merged.amount > 0
              ? merged.amount
              : 1;
          const isPixelAmount = rawAmount > 30;
          const stepMag = isPixelAmount ? Math.round(rawAmount) : 120;
          if (!isPixelAmount && rep === undefined) {
            rep = Math.max(1, Math.min(100, Math.round(rawAmount)));
          }
          if (dir === "up") {
            deltaY = stepMag;
          } else if (dir === "down") {
            deltaY = -stepMag;
          } else if (dir === "left") {
            deltaY = 0;
            deltaX = stepMag;
          } else if (dir === "right") {
            deltaY = 0;
            deltaX = -stepMag;
          }
        }

        const finalDeltaY = deltaY ?? -120;
        const finalRep = rep ?? 1;
        const resolvedApp =
          typeof merged.app === "string" ? merged.app : activeApp;
        const resolvedWin =
          typeof merged.window_id === "number"
            ? merged.window_id
            : (!resolvedApp || resolvedApp === activeApp)
              ? activeWindowId
              : undefined;
        const resolvedPid =
          typeof merged.pid === "number"
            ? merged.pid
            : activePid !== undefined &&
                (!resolvedApp || resolvedApp === activeApp) &&
                (resolvedWin === undefined || resolvedWin === activeWindowId)
              ? activePid
              : undefined;
        const preferBackground =
          typeof merged.prefer_background === "boolean"
            ? merged.prefer_background
            : undefined;
        await guardOp(
          `scroll(${finalDeltaY}${finalRep > 1 ? ` x${finalRep}` : ""})`,
          await allowMouseYieldFor({
            prefer_background: preferBackground,
            app: resolvedApp,
            window_id: resolvedWin,
          })
        );
        return this.engine.scrollTarget({
          app: resolvedApp,
          pid: resolvedPid,
          window_id: resolvedWin,
          x,
          y,
          delta_x: deltaX,
          delta_y: finalDeltaY,
          repeat: finalRep,
          delay_ms: typeof merged.delay_ms === "number" ? merged.delay_ms : 35,
          prefer_background: preferBackground,
        });
      },

      drag: async (
        x1OrOpts:
          | number
          | {
              x1: number;
              y1: number;
              x2: number;
              y2: number;
              duration_ms?: number;
              app?: string;
              pid?: number;
              window_id?: number;
              prefer_background?: boolean;
            },
        y1Arg?: number,
        x2Arg?: number,
        y2Arg?: number,
        durationOrOpts?:
          | number
          | { app?: string; pid?: number; window_id?: number; duration_ms?: number; prefer_background?: boolean },
        opts?: { app?: string; pid?: number; window_id?: number; prefer_background?: boolean }
      ) => {
        let x1: unknown;
        let y1: unknown;
        let x2: unknown;
        let y2: unknown;
        let merged: Record<string, unknown>;
        let durationMs = 250;

        if (isPlainObject(x1OrOpts)) {
          merged = { ...x1OrOpts };
          x1 = merged.x1;
          y1 = merged.y1;
          x2 = merged.x2;
          y2 = merged.y2;
          if (typeof merged.duration_ms === "number" && Number.isFinite(merged.duration_ms)) {
            durationMs = merged.duration_ms;
          }
        } else if (isPlainObject(durationOrOpts)) {
          merged = { ...durationOrOpts, ...(isPlainObject(opts) ? opts : {}) };
          x1 = x1OrOpts;
          y1 = y1Arg;
          x2 = x2Arg;
          y2 = y2Arg;
          if (typeof merged.duration_ms === "number" && Number.isFinite(merged.duration_ms)) {
            durationMs = merged.duration_ms;
          }
        } else {
          merged = isPlainObject(opts) ? { ...opts } : {};
          x1 = x1OrOpts;
          y1 = y1Arg;
          x2 = x2Arg;
          y2 = y2Arg;
          if (typeof durationOrOpts === "number" && Number.isFinite(durationOrOpts)) {
            durationMs = durationOrOpts;
          }
        }

        if (
          typeof x1 !== "number" || !Number.isFinite(x1) ||
          typeof y1 !== "number" || !Number.isFinite(y1) ||
          typeof x2 !== "number" || !Number.isFinite(x2) ||
          typeof y2 !== "number" || !Number.isFinite(y2)
        ) {
          throw new HandsError({
            code: "internal_error",
            message:
              "hands.drag requires numeric x1, y1, x2, y2: hands.drag(x1, y1, x2, y2, durationMs?, opts?) or hands.drag({ x1, y1, x2, y2, ... }).",
            retryable: false,
          });
        }

        const resolvedApp =
          typeof merged.app === "string" ? merged.app : activeApp;
        const resolvedWin =
          typeof merged.window_id === "number"
            ? merged.window_id
            : (!resolvedApp || resolvedApp === activeApp)
              ? activeWindowId
              : undefined;
        const resolvedPid =
          typeof merged.pid === "number"
            ? merged.pid
            : activePid !== undefined &&
                (!resolvedApp || resolvedApp === activeApp) &&
                (resolvedWin === undefined || resolvedWin === activeWindowId)
              ? activePid
              : undefined;
        const preferBackground =
          typeof merged.prefer_background === "boolean"
            ? merged.prefer_background
            : undefined;
        await guardOp(
          "drag",
          await allowMouseYieldFor({
            prefer_background: preferBackground,
            app: resolvedApp,
            window_id: resolvedWin,
          })
        );
        return this.engine.dragTarget({
          app: resolvedApp,
          pid: resolvedPid,
          window_id: resolvedWin,
          x1,
          y1,
          x2,
          y2,
          duration_ms: durationMs,
          prefer_background: preferBackground,
        });
      },

      wait: async (ms: number) => waitMsImpl(ms),
      sleep: async (ms: number) => waitMsImpl(ms),

      waitFor: async (
        optsOrText:
          | string
          | {
              app?: string;
              window_id?: number;
              label?: string;
              role?: string;
              ocr_text?: string;
              timeout_ms?: number;
              poll_ms?: number;
            }
      ) => {
        const opts =
          typeof optsOrText === "string"
            ? { ocr_text: optsOrText }
            : isPlainObject(optsOrText)
              ? { ...optsOrText }
              : {};
        const resolvedApp = typeof opts.app === "string" ? opts.app : activeApp;
        const resolvedWin =
          typeof opts.window_id === "number"
            ? opts.window_id
            : (!resolvedApp || resolvedApp === activeApp)
              ? activeWindowId
              : undefined;
        await guardOp(`waitFor(${String(opts.ocr_text ?? opts.label ?? opts.role ?? "UI")})`, false);
        return this.engine.waitFor({
          app: resolvedApp,
          window_id: resolvedWin,
          label: typeof opts.label === "string" ? opts.label : undefined,
          role: typeof opts.role === "string" ? opts.role : undefined,
          ocr_text: typeof opts.ocr_text === "string" ? opts.ocr_text : undefined,
          timeout_ms: typeof opts.timeout_ms === "number" ? opts.timeout_ms : undefined,
          poll_ms: typeof opts.poll_ms === "number" ? opts.poll_ms : undefined,
          signal: abortController.signal,
        });
      },
    };

    const sandbox = {
      hands: handsApi,
      state: this.persistentState,
      log: (...args: unknown[]) => {
        const line = args
          .map((a) => {
            if (typeof a === "string") return a;
            try {
              return JSON.stringify(sanitizeScriptValueForOutput(a));
            } catch {
              return "[unserializable]";
            }
          })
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
      const execPromise = Promise.resolve(
        script.runInContext(context, {
          timeout: Math.min(timeoutMs, 10_000),
        })
      );
      // Prevent unhandledRejection crash if execPromise rejects after timeoutPromise wins Promise.race
      execPromise.catch(() => undefined);

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          abortController.abort();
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
      let errMsg: string;
      if (err instanceof Error) {
        errMsg = err.message;
      } else {
        try {
          errMsg = String(err);
        } catch {
          errMsg = "[non-stringifiable error]";
        }
      }
      const payload =
        err instanceof HandsError
          ? { code: String(err.code), message: err.message }
          : {
              code: "script_error",
              message: errMsg,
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

function sanitizeScriptValueForOutput(val: unknown, seen = new WeakSet<object>()): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "bigint") return val.toString();
  if (typeof val !== "object") return val;
  if (types.isDate(val)) return val.toISOString();
  if (types.isRegExp(val)) return val.toString();
  if (seen.has(val)) return "[Circular]";
  seen.add(val);
  if (Array.isArray(val)) return val.map((item) => sanitizeScriptValueForOutput(item, seen));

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
    Object.defineProperty(out, k, {
      value: sanitizeScriptValueForOutput(v, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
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
