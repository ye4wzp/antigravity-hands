import {
  HandsError,
  type BatchStep,
  type DriverHealth,
  type FocusAppResult,
  type IDriverClient,
  type ListWindowsResult,
  type ObserveMode,
  type OcrResult,
  type Rect,
} from "../types.js";
import {
  HandsEngine,
  formatBatchCompact,
  formatScreenshotMetaCompact,
  formatWindowsCompact,
} from "../engine/batch.js";
import { HandsScriptRunner, formatScriptResultCompact } from "../engine/script.js";
import { SnapshotStore } from "../engine/snapshot.js";
import { SafetyPolicyEngine, loadSafetyConfig } from "../safety/policy.js";
import { formatAuditOneLiner } from "../diagnostics/audit.js";
import { StdioDriverClient } from "../driver/client.js";
import { getPackageVersion } from "../driver/locator.js";
import { TelemetryStore } from "../sidecar/telemetry.js";
import type { JsonRpcRequest } from "./protocol.js";

export const SERVER_NAME = "antigravity-hands";
export const SERVER_VERSION = getPackageVersion();
export const MCP_PROTOCOL_VERSION = "2024-11-05";

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * High-cohesion 13-tool MCP surface including Codex `cua_repl`-inspired `hands_script`.
 * Legacy v0.1/v0.2 names remain routed silently as aliases.
 */
const TOOL_DEFINITIONS: ToolDef[] = [
  {
    name: "hands_status",
    description:
      "Check native driver health, OS permissions (Accessibility/Screen Recording), capabilities, and Esc emergency-stop state.",
    inputSchema: {
      type: "object",
      properties: {
        reset_emergency_stop: {
          type: "boolean",
          description: "Clear latched Esc emergency stop ONLY after explicit user approval.",
        },
      },
    },
  },
  {
    name: "hands_list_windows",
    description:
      "List desktop windows in compact single-line format grouped into [VISIBLE] and [MINIMIZED / OTHER SPACE] in one call.",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "Optional filter by application name." },
        include_minimized: {
          type: "boolean",
          description: "Include minimized/other-Space windows (default true).",
        },
        json: { type: "boolean", description: "Return raw JSON instead of compact text (default false)." },
      },
    },
  },
  {
    name: "hands_focus_app",
    description:
      "Reliably bring an app/window on-screen: unhides, activates, un-minimizes Dock windows, reopens windowless apps (like WPS/Finder), or launches if not running, and returns fresh window_id & bounds.",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "Application name (e.g. 'WPS Office', 'Notes', '微信')." },
        pid: { type: "number" },
        window_id: { type: "number" },
        launch: { type: "boolean", description: "Launch/reopen app if not running or windowless (default true)." },
      },
    },
  },
  {
    name: "hands_observe",
    description:
      "Primary desktop observer: mode='auto' reads background accessibility tree (@e1..@eN) and auto-augments with offline Chinese/English OCR (@m1..@mN) if AX nodes are sparse; also supports mode='ax' | 'ocr' | 'both'.",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "Application name." },
        window_id: { type: "number", description: "Specific window_id." },
        mode: {
          type: "string",
          enum: ["auto", "ax", "ocr", "both"],
          description: "Observation strategy (default 'auto').",
        },
        include_ocr: { type: "boolean", description: "Shorthand for mode='both' when mode is omitted." },
        min_ax_nodes: { type: "number", description: "Auto-trigger OCR fallback if AX has fewer nodes (default 5)." },
        max_depth: { type: "number" },
        max_nodes: { type: "number" },
        languages: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "hands_screenshot",
    description:
      "Capture a silent window-scoped screenshot (fast compact JPEG by default). Set annotate=true for Set-of-Marks numbered badges (#1..#N) paired with clickable @m1..@mN refs. Automatically rejects blank/minimized frames.",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string" },
        window_id: { type: "number" },
        max_width: { type: "number", description: "Width cap in px (default 1024)." },
        format: { type: "string", enum: ["jpeg", "png"], description: "Image format (default 'jpeg')." },
        annotate: {
          type: "boolean",
          description: "Overlay numbered Set-of-Marks badges (#1..#N) and return clickable @m1..@mN refs.",
        },
        languages: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "hands_click",
    description:
      "Click, double-click (click_count=2), or right-click (button='right') by @ref (@e1/@m1), semantic (app+label/role), direct ocr_text, or logical (x,y). On macOS, defaults to zero-focus background delivery (AXPress or window-routed CGEventPostToPid with 0px cursor warp); set prefer_background=false to force foreground click.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Element ref like '@e3' or '@m5'." },
        snapshot_id: { type: "string" },
        app: { type: "string" },
        window_id: { type: "number" },
        label: { type: "string" },
        role: { type: "string" },
        ocr_text: { type: "string", description: "Find & click visible text via native OCR (auto-ranks short button labels over long paragraphs and tolerates icon prefixes)." },
        exclude_text: { type: "string", description: "Optional substring to exclude when matching ocr_text (e.g. skip a long description line)." },
        x: { type: "number" },
        y: { type: "number" },
        button: { type: "string", enum: ["left", "right"], description: "Mouse button (default 'left')." },
        click_count: { type: "number", description: "1=click (default), 2=double-click." },
        prefer_background: { type: "boolean", description: "Use zero-focus background delivery (AXPress / window-routed CGEventPostToPid) first without stealing focus or moving the cursor (default true)." },
        allow_destructive: {
          type: "boolean",
          description: "Set true ONLY after explicit user confirmation for Send/Delete/Pay actions.",
        },
        restore_cursor: { type: "boolean" },
      },
    },
  },
  {
    name: "hands_type_text",
    description:
      "Enter UTF-8 text with full Chinese/CJK/Emoji support. On macOS, defaults to zero-focus background delivery (AXSetValue or Unicode CGEventPostToPid without touching clipboard or stealing focus); falls back to foreground lossless clipboard save->paste->restore when prefer_background=false or method='clipboard'. Blocks password fields.",
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string" },
        ref: { type: "string" },
        snapshot_id: { type: "string" },
        app: { type: "string" },
        window_id: { type: "number" },
        label: { type: "string" },
        role: { type: "string" },
        clear_first: { type: "boolean" },
        method: { type: "string", enum: ["auto", "clipboard", "keystrokes"] },
        prefer_background: { type: "boolean", description: "Use zero-focus background delivery first (default true)." },
      },
    },
  },
  {
    name: "hands_key",
    description:
      "Press a single key (key='pagedown', optional repeat=29, delay_ms=35) OR a keyboard shortcut chord (keys=['cmd', 's']). When app/window_id is given on macOS, delivers directly to the target process in the background without stealing focus (prefer_background=true by default).",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "Target app (enables zero-focus background delivery on macOS, or focus verification in foreground mode)." },
        window_id: { type: "number" },
        key: { type: "string", description: "Key name: enter, tab, pagedown, pageup, escape, backspace, up, down, left, right, space..." },
        modifiers: { type: "array", items: { type: "string" }, description: "Modifiers: cmd, ctrl, alt, option, shift." },
        keys: { type: "array", items: { type: "string" }, description: "Shortcut chord, e.g. ['cmd', 'k']." },
        repeat: { type: "number", description: "Repeat count 1..100 (default 1)." },
        delay_ms: { type: "number", description: "Delay between repeats in ms (default 35)." },
        prefer_background: { type: "boolean", description: "Deliver to target process without stealing focus when app/window_id is set (default true)." },
      },
    },
  },
  {
    name: "hands_scroll",
    description:
      "Scroll vertically/horizontally at logical coordinates (x, y) with optional native repeat. When app/window_id is given on macOS, uses zero-focus background wheel delivery (0px cursor warp) by default.",
    inputSchema: {
      type: "object",
      required: ["x", "y"],
      properties: {
        app: { type: "string" },
        window_id: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
        delta_x: { type: "number" },
        delta_y: { type: "number", description: "Negative scrolls down (default -120)." },
        repeat: { type: "number", description: "Repeat count 1..100 (default 1)." },
        delay_ms: { type: "number", description: "Delay between repeats in ms (default 35)." },
        prefer_background: { type: "boolean", description: "Deliver scroll events in background without moving the cursor when app/window_id is set (default true)." },
      },
    },
  },
  {
    name: "hands_drag",
    description:
      "Drag mouse from (x1, y1) to (x2, y2). When app/window_id is given on macOS, supports zero-focus background drag by default (set prefer_background=false for foreground drag).",
    inputSchema: {
      type: "object",
      required: ["x1", "y1", "x2", "y2"],
      properties: {
        app: { type: "string" },
        window_id: { type: "number" },
        x1: { type: "number" },
        y1: { type: "number" },
        x2: { type: "number" },
        y2: { type: "number" },
        duration_ms: { type: "number" },
        prefer_background: { type: "boolean", description: "Deliver drag in background without moving cursor when app/window_id is set (default true)." },
      },
    },
  },
  {
    name: "hands_wait_for",
    description: "Poll live AX tree or native OCR until a target element/text appears or timeout.",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string" },
        window_id: { type: "number" },
        label: { type: "string" },
        role: { type: "string" },
        ocr_text: { type: "string" },
        timeout_ms: { type: "number", description: "Timeout in ms (default 8000)." },
        poll_ms: { type: "number", description: "Polling interval in ms (default 350)." },
      },
    },
  },
  {
    name: "hands_batch",
    description:
      "Execute a linear multi-step sequence in one turn with automatic glow HUD, Esc abort safety, native repeat on key/scroll, and optional final_observe=true.",
    inputSchema: {
      type: "object",
      required: ["steps"],
      properties: {
        steps: {
          type: "array",
          description: "Actions: focus_app, observe, click, double_click, right_click, type_text, key/press_key/hotkey, scroll, drag, wait, wait_for.",
          items: {
            type: "object",
            required: ["action"],
            properties: {
              action: { type: "string" },
            },
            additionalProperties: true,
          },
        },
        restore_focus: { type: "boolean" },
        restore_cursor: { type: "boolean" },
        show_hud: { type: "boolean" },
        hud_bounds: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
        },
        final_observe: { type: "boolean" },
        final_observe_mode: { type: "string", enum: ["auto", "ax", "ocr", "both"] },
        final_observe_delay_ms: { type: "number" },
        reset_emergency_stop: { type: "boolean" },
      },
    },
  },
  {
    name: "hands_script",
    description:
      "Codex-style persistent async JavaScript sandbox for fast multi-step desktop workflows with loops & conditionals (if/for/while). Exposes `hands` (windows, focus, observe, screenshot, click, doubleClick, rightClick, type, key, scroll, drag, wait, waitFor — all accept both positional and object-style options), persistent `state` across calls, and `log(...)`. `observe()` returns `{ lines, items, text, find(), findItem(), findBelow(), findNear(), isNearBottom() }`. Enforces all safety policies, HUD glow, and Esc emergency stop.",
    inputSchema: {
      type: "object",
      required: ["code"],
      properties: {
        code: {
          type: "string",
          description:
            "Async JavaScript body (supports await & return). All hands.* methods accept positional or object params: `hands.focus('App', { window_id })`, `hands.observe({ app, window_id, mode })`, `hands.type('txt', opts) | hands.type({ text, ... })`, `hands.key('enter' | ['cmd','t'], opts) | hands.key({ key|keys, ... })`, `hands.scroll(x, y, -300, opts) | hands.scroll({ x, y, delta_y, repeat, ... })`.",
        },
        reset: { type: "boolean", description: "Clear persistent `state` before running (default false)." },
        timeout_ms: { type: "number", description: "Execution timeout in ms (default 30000, max 120000)." },
        max_ops: { type: "number", description: "Max hands.* calls allowed in this run (default 80)." },
        show_hud: { type: "boolean", description: "Show screenshot-invisible HUD glow (default true)." },
        restore_focus: { type: "boolean" },
        restore_cursor: { type: "boolean" },
        reset_emergency_stop: { type: "boolean" },
      },
    },
  },
];

export class HandsMcpServer {
  private readonly snapshots = new SnapshotStore();
  private readonly safety: SafetyPolicyEngine;
  private readonly telemetry: TelemetryStore;
  private readonly engine: HandsEngine;
  private readonly scriptRunner: HandsScriptRunner;

  constructor(
    private readonly driver: IDriverClient,
    safety?: SafetyPolicyEngine,
    telemetry?: TelemetryStore
  ) {
    this.safety = safety ?? new SafetyPolicyEngine(loadSafetyConfig());
    this.telemetry = telemetry ?? new TelemetryStore();
    this.engine = new HandsEngine(this.driver, this.snapshots, this.safety, this.telemetry);
    this.scriptRunner = new HandsScriptRunner(
      this.driver,
      this.engine,
      this.safety,
      this.telemetry
    );
    if (this.driver instanceof StdioDriverClient) {
      this.driver.setUnexpectedExitHandler((info) => {
        this.telemetry.audit.record({
          source: "driver",
          tool: "driver_process",
          mode: "system",
          ok: false,
          severity: "error",
          error_code: "driver_unavailable",
          anomalies: ["driver_exit"],
          summary: `Native driver (${info.instanceTag}) exited unexpectedly (code=${info.code}, signal=${info.signal})${info.stderrTail.length ? `: ${info.stderrTail.slice(-2).join(" | ")}` : ""}`,
        });
      });
    }
  }

  public async handleRequest(req: JsonRpcRequest): Promise<unknown> {
    switch (req.method) {
      case "initialize":
        return {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
        };
      case "notifications/initialized":
      case "notifications/cancelled":
        if (req.method === "notifications/cancelled") {
          const shouldRelease =
            !(this.driver instanceof StdioDriverClient) || this.driver.hasRunningProcess();
          if (shouldRelease) {
            await this.driver.call("release_keys", undefined, 1000).catch(() => undefined);
          }
        }
        return undefined;
      case "ping":
        return {};
      case "tools/list":
        return { tools: TOOL_DEFINITIONS };
      case "tools/call":
        return this.handleToolCall(req.params ?? {});
      default: {
        const err = new Error(`Method not found: ${req.method}`) as Error & {
          rpcCode: number;
        };
        err.rpcCode = -32601;
        throw err;
      }
    }
  }

  private async handleToolCall(params: Record<string, unknown>): Promise<{
    content: Array<
      | { type: "text"; text: string }
      | { type: "image"; data: string; mimeType: string }
    >;
    isError?: boolean;
  }> {
    const name = String(params.name ?? "");
    const args = (params.arguments ?? {}) as Record<string, unknown>;

    try {
      switch (name) {
        case "hands_status": {
          if (args.reset_emergency_stop) {
            await this.driver.call("reset_stop");
            this.telemetry.setEmergencyStop(false, "Reset via hands_status");
          }
          const h = await this.driver.call<DriverHealth>("health");
          this.engine.setDriverCapabilities(h.capabilities ?? []);
          this.telemetry.updateDriverInfo(h, "mcp");
          const audit24h = this.telemetry.audit.summarize({ hours: 24 });
          const summaryLines = [
            `driver: ${h.driver} v${h.version} (${h.os}/${h.arch} ${h.os_version})${typeof h.rss_mb === "number" ? ` · rss=${h.rss_mb}MB` : ""}`,
            `permissions: accessibility=${h.permissions.accessibility} screen_recording=${h.permissions.screen_recording}`,
            `emergency_stopped: ${h.emergency_stopped || this.telemetry.isEmergencyStopRequested()}`,
            `capabilities: ${h.capabilities.join(", ")}`,
            formatAuditOneLiner(audit24h),
          ];
          if (h.sck_circuit_open) {
            summaryLines.push("warning: ScreenCaptureKit circuit breaker active (temporarily using CLI fallback)");
          }
          return this.textResult(summaryLines.join("\n"));
        }

        case "hands_list_windows": {
          const includeMinimized =
            typeof args.include_minimized === "boolean"
              ? args.include_minimized
              : true;
          const res = await this.driver.call<ListWindowsResult>("list_windows", {
            app: args.app,
            include_minimized: includeMinimized,
          });
          // Redact window titles of protected credential apps so secrets in titles aren't leaked
          const sanitized: ListWindowsResult = {
            ...res,
            windows: res.windows.map((w) =>
              this.safety.checkApp(w.app).allowed ? w : { ...w, title: "[protected]" }
            ),
          };
          if (args.json) {
            return this.textResult(JSON.stringify(sanitized));
          }
          return this.textResult(formatWindowsCompact(sanitized));
        }

        case "hands_focus_app": {
          const start = Date.now();
          this.engine.assertCanMutate("focus_app");
          this.engine.assertAppAllowedWithRuntime(args.app as string | undefined);
          const res = await this.driver.call<FocusAppResult>("focus_app", {
            app: args.app,
            pid: args.pid,
            window_id: args.window_id,
            launch: args.launch ?? true,
          });
          if (res.app) {
            this.engine.assertAppAllowedWithRuntime(res.app);
          }
          this.telemetry.recordEvent({
            tool: "hands_focus_app",
            mode: "foreground",
            app: res.app ?? (args.app as string | undefined),
            window_id: res.window_id,
            summary: `Focused ${res.app ?? String(args.app ?? "window")}${res.unminimized ? " (un-minimized)" : ""}`,
            duration_ms: Date.now() - start,
            ok: true,
          });
          return this.textResult(JSON.stringify(res));
        }

        case "hands_observe": {
          const res = await this.engine.observe({
            app: args.app as string | undefined,
            window_id: args.window_id as number | undefined,
            mode: args.mode as ObserveMode | undefined,
            include_ocr: args.include_ocr as boolean | undefined,
            min_ax_nodes: args.min_ax_nodes as number | undefined,
            max_depth: args.max_depth as number | undefined,
            max_nodes: args.max_nodes as number | undefined,
            languages: args.languages as string[] | undefined,
          });
          return this.textResult(
            `strategy: ${res.strategy} (ax=${res.ax_count}, ocr=${res.ocr_count})\n${res.compact}`
          );
        }

        case "hands_ax_snapshot": {
          const snap = await this.engine.takeSnapshot({
            app: args.app as string | undefined,
            window_id: args.window_id as number | undefined,
            max_depth: args.max_depth as number | undefined,
            max_nodes: args.max_nodes as number | undefined,
            include_menubar: args.include_menubar as boolean | undefined,
          });
          return this.textResult(SnapshotStore.formatCompact(snap));
        }

        case "hands_ocr": {
          this.engine.assertAppAllowedWithRuntime(args.app as string | undefined);
          const ocr = await this.driver.call<OcrResult>("ocr", {
            app: args.app,
            window_id: args.window_id,
            languages: args.languages ?? ["zh-Hans", "zh-Hant", "en-US"],
          });
          if (ocr.app) {
            this.engine.assertAppAllowedWithRuntime(ocr.app);
          }
          const compact = ocr.lines
            .map((l) => `${JSON.stringify(l.text)} @(${Math.round(l.center.x)},${Math.round(l.center.y)})`)
            .join("\n");
          return this.textResult(`ocr lines: ${ocr.lines.length}\n${compact}`);
        }

        case "hands_screenshot": {
          const { shot, snapshot_id } = await this.engine.takeScreenshot({
            app: args.app as string | undefined,
            window_id: args.window_id as number | undefined,
            max_width: args.max_width as number | undefined,
            format: args.format as "png" | "jpeg" | undefined,
            annotate: args.annotate as boolean | undefined,
            languages: args.languages as string[] | undefined,
          });

          return {
            content: [
              { type: "text", text: formatScreenshotMetaCompact(shot, snapshot_id) },
              {
                type: "image",
                data: shot.data_base64,
                mimeType: shot.mime_type,
              },
            ],
          };
        }

        case "hands_click":
        case "hands_double_click":
        case "hands_right_click": {
          const res = await this.engine.clickTarget({
            ref: args.ref as string | undefined,
            snapshot_id: args.snapshot_id as string | undefined,
            app: args.app as string | undefined,
            window_id: args.window_id as number | undefined,
            label: args.label as string | undefined,
            role: args.role as string | undefined,
            ocr_text: args.ocr_text as string | undefined,
            exclude_text: args.exclude_text as string | undefined,
            x: args.x as number | undefined,
            y: args.y as number | undefined,
            button:
              name === "hands_right_click"
                ? "right"
                : ((args.button as "left" | "right" | undefined) ?? "left"),
            click_count:
              name === "hands_double_click"
                ? 2
                : ((args.click_count as number | undefined) ?? 1),
            prefer_background: args.prefer_background as boolean | undefined,
            allow_destructive: args.allow_destructive as boolean | undefined,
            restore_cursor: args.restore_cursor as boolean | undefined,
          });
          return this.textResult(JSON.stringify(res));
        }

        case "hands_type_text": {
          if (typeof args.text !== "string") {
            throw new HandsError({
              code: "internal_error",
              message: "hands_type_text requires a string `text` argument.",
              retryable: false,
            });
          }
          const res = await this.engine.typeText({
            text: args.text,
            ref: args.ref as string | undefined,
            snapshot_id: args.snapshot_id as string | undefined,
            app: args.app as string | undefined,
            window_id: args.window_id as number | undefined,
            label: args.label as string | undefined,
            role: args.role as string | undefined,
            clear_first: args.clear_first as boolean | undefined,
            method: args.method as "auto" | "clipboard" | "keystrokes" | undefined,
            prefer_background: args.prefer_background as boolean | undefined,
          });
          return this.textResult(JSON.stringify(res));
        }

        case "hands_key":
        case "hands_press_key":
        case "hands_hotkey": {
          const res = await this.engine.pressKeyOrChord({
            app: args.app as string | undefined,
            window_id: args.window_id as number | undefined,
            key: args.key as string | undefined,
            keys: args.keys as string[] | undefined,
            modifiers: args.modifiers as string[] | undefined,
            repeat: args.repeat as number | undefined,
            delay_ms: args.delay_ms as number | undefined,
            prefer_background: args.prefer_background as boolean | undefined,
          });
          return this.textResult(JSON.stringify(res));
        }

        case "hands_scroll": {
          const sx = Number(args.x);
          const sy = Number(args.y);
          if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
            throw new HandsError({
              code: "internal_error",
              message: "hands_scroll requires finite numeric `x` and `y` coordinates.",
              retryable: false,
            });
          }
          const res = await this.engine.scrollTarget({
            app: args.app as string | undefined,
            window_id: args.window_id as number | undefined,
            x: sx,
            y: sy,
            delta_x: args.delta_x as number | undefined,
            delta_y: args.delta_y as number | undefined,
            repeat: args.repeat as number | undefined,
            delay_ms: args.delay_ms as number | undefined,
            prefer_background: args.prefer_background as boolean | undefined,
          });
          return this.textResult(JSON.stringify(res));
        }

        case "hands_drag": {
          const x1 = Number(args.x1);
          const y1 = Number(args.y1);
          const x2 = Number(args.x2);
          const y2 = Number(args.y2);
          if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
            throw new HandsError({
              code: "internal_error",
              message: "hands_drag requires finite numeric `x1`, `y1`, `x2`, `y2` coordinates.",
              retryable: false,
            });
          }
          const res = await this.engine.dragTarget({
            app: args.app as string | undefined,
            window_id: args.window_id as number | undefined,
            x1,
            y1,
            x2,
            y2,
            duration_ms: args.duration_ms as number | undefined,
            prefer_background: args.prefer_background as boolean | undefined,
          });
          return this.textResult(JSON.stringify(res));
        }

        case "hands_wait_for": {
          const res = await this.engine.waitFor({
            app: args.app as string | undefined,
            window_id: args.window_id as number | undefined,
            label: args.label as string | undefined,
            role: args.role as string | undefined,
            ocr_text: args.ocr_text as string | undefined,
            timeout_ms: args.timeout_ms as number | undefined,
            poll_ms: args.poll_ms as number | undefined,
          });
          return this.textResult(JSON.stringify(res));
        }

        case "hands_batch": {
          const res = await this.engine.runBatch({
            steps: (args.steps ?? []) as BatchStep[],
            restore_focus: args.restore_focus as boolean | undefined,
            restore_cursor: args.restore_cursor as boolean | undefined,
            show_hud: args.show_hud as boolean | undefined,
            hud_bounds: args.hud_bounds as Rect | undefined,
            reset_emergency_stop: args.reset_emergency_stop as boolean | undefined,
            final_observe: args.final_observe as boolean | undefined,
            final_observe_mode: args.final_observe_mode as ObserveMode | undefined,
            final_observe_delay_ms: args.final_observe_delay_ms as number | undefined,
          });
          return {
            content: [{ type: "text", text: formatBatchCompact(res) }],
            isError: !res.ok,
          };
        }

        case "hands_script": {
          const res = await this.scriptRunner.run({
            code: String(args.code ?? ""),
            reset: args.reset as boolean | undefined,
            timeout_ms: args.timeout_ms as number | undefined,
            max_ops: args.max_ops as number | undefined,
            show_hud: args.show_hud as boolean | undefined,
            restore_focus: args.restore_focus as boolean | undefined,
            restore_cursor: args.restore_cursor as boolean | undefined,
            reset_emergency_stop: args.reset_emergency_stop as boolean | undefined,
          });
          const content: Array<
            | { type: "text"; text: string }
            | { type: "image"; data: string; mimeType: string }
          > = [{ type: "text", text: formatScriptResultCompact(res) }];
          if (res.screenshot) {
            content.push({
              type: "image",
              data: res.screenshot.data_base64,
              mimeType: res.screenshot.mime_type,
            });
          }
          return { content, isError: !res.ok };
        }

        default:
          return {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          };
      }
    } catch (err) {
      const payload =
        err instanceof HandsError
          ? err.toJSON()
          : {
              code: "internal_error",
              message: err instanceof Error ? err.message : String(err),
            };
      const errMode =
        payload.code === "emergency_stop"
          ? "system"
          : payload.code === "policy_blocked" || payload.code === "secure_field_refused"
            ? "blocked"
            : name === "hands_script"
              ? "script"
              : name === "hands_observe" || name === "hands_screenshot"
                ? "observe"
                : "foreground";
      this.telemetry.recordEvent({
        tool: name,
        mode: errMode,
        app: typeof args.app === "string" ? args.app : undefined,
        window_id: typeof args.window_id === "number" ? args.window_id : undefined,
        summary: `${payload.code}: ${payload.message.slice(0, 140)}`,
        ok: false,
        error_code: payload.code,
      });
      return {
        content: [{ type: "text", text: JSON.stringify({ error: payload }) }],
        isError: true,
      };
    }
  }

  private textResult(text: string) {
    return {
      content: [{ type: "text" as const, text }],
    };
  }
}
