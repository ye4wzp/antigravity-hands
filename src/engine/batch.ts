import {
  HandsError,
  type AxNode,
  type AxSnapshotResult,
  type BatchResult,
  type BatchStep,
  type BatchStepReport,
  type DriverHealth,
  type FocusAppResult,
  type FocusState,
  type IDriverClient,
  type ListWindowsResult,
  type ObserveMode,
  type ObserveResult,
  type OcrResult,
  type Rect,
  type ScreenshotResult,
  type StoredSnapshot,
} from "../types.js";
import { SafetyPolicyEngine } from "../safety/policy.js";
import type { AnomalyCode } from "../diagnostics/audit.js";
import { TelemetryStore } from "../sidecar/telemetry.js";
import { pickBestOcrLine } from "./matcher.js";
import { SnapshotStore } from "./snapshot.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function centerOf(rect: Rect): { x: number; y: number } {
  return {
    x: Math.round(rect.x + rect.width / 2),
    y: Math.round(rect.y + rect.height / 2),
  };
}

/**
 * Chromium/Gecko web browsers frequently report AXPress/AXSetValue success on web-DOM
 * nodes without triggering React/Vue/SPA JS listeners. Route their interactions via
 * window-routed background CGEventPostToPid (or foreground clicks) instead of AX actions.
 * Safari (WebKit) is excluded here for AXPress because WebKit executes AXPress reliably in
 * background while dropping inactive CGEventPostToPid mouse events.
 */
function isWebBrowserApp(appName?: string): boolean {
  if (!appName) return false;
  return /\b(chrome|chromium|safari|edge|arc|firefox|brave|dia|opera|vivaldi|atlas|comet)\b|浏览器/i.test(
    appName
  );
}

function isSafariApp(appName?: string): boolean {
  if (!appName) return false;
  return /\bsafari\b|safari浏览器/i.test(appName);
}

/**
 * Empirically verified macOS apps whose UI toolkits (Qt QNSView / WebKit WKWebView) drop
 * synthetic mouse/scroll/text CGEventPostToPid events when the window is inactive.
 * They still enjoy Tier-1 background AXPress/AXSetValue on accessible controls, while
 * coordinate/OCR clicks, scrolling, and typing route safely through foreground with
 * `focus_mismatch` verification instead of silently dropping events.
 */
function dropsInactiveBackgroundPidEvents(appName?: string): boolean {
  if (!appName) return false;
  return isSafariApp(appName) || /\b(wps|wpsoffice|wechat|weixin|qq|dingtalk)\b|微信|钉钉/i.test(appName);
}

/**
 * Checks whether a string contains Unicode astral code points (> U+FFFF, e.g. emoji surrogate pairs).
 * Chromium's macOS renderer accepts all BMP characters (ASCII + Chinese/CJK + symbols) via
 * background CGEventPostToPid Unicode events, but drops astral surrogate pairs unless pasted.
 */
function hasAstralUnicode(text: string): boolean {
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) > 0xffff) return true;
  }
  return false;
}

export function formatWindowsCompact(res: ListWindowsResult): string {
  const visible = res.windows.filter((w) => !w.is_minimized);
  const offscreen = res.windows.filter((w) => w.is_minimized);
  const lines: string[] = [
    `frontmost: ${res.frontmost_app ?? "unknown"} | visible: ${visible.length} | minimized/other-space: ${offscreen.length}`,
  ];

  const fmt = (w: ListWindowsResult["windows"][number]) => {
    const b = w.bounds;
    const titlePart = w.title ? ` "${w.title.slice(0, 72)}"` : "";
    const frontTag = w.is_frontmost ? " *frontmost*" : "";
    return `#${w.window_id} | ${w.app} (pid ${w.pid})${titlePart} | [${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)}x${Math.round(b.height)}]${frontTag}`;
  };

  if (visible.length > 0) {
    lines.push("[VISIBLE]");
    for (const w of visible) lines.push(fmt(w));
  }
  if (offscreen.length > 0) {
    lines.push("[MINIMIZED / OTHER SPACE]");
    for (const w of offscreen) lines.push(fmt(w));
  }
  if (visible.length === 0 && offscreen.length === 0) {
    lines.push("(no matching windows)");
  }
  return lines.join("\n");
}

export function formatBatchCompact(res: BatchResult): string {
  const header = `batch: ${res.ok ? "OK" : "FAILED"} (${res.completed_steps}/${res.total_steps} steps, ${res.total_duration_ms}ms)${res.final_snapshot_id ? ` | snapshot_id: ${res.final_snapshot_id}` : ""}`;
  const lines = [header];
  if (res.aborted_reason) {
    lines.push(`aborted: ${res.aborted_reason}`);
  }
  for (const s of res.steps) {
    if (s.ok) {
      let brief = "";
      if (s.data && typeof s.data === "object") {
        const d = s.data as Record<string, unknown>;
        if (typeof d.compact === "string") {
          brief = `snapshot=${String(d.snapshot_id ?? "")} nodes=${String(d.node_count ?? "")}`;
        } else {
          brief = JSON.stringify(d);
        }
      }
      lines.push(`#${s.index} ${s.action} (${s.duration_ms}ms): ok${brief ? ` ${brief}` : ""}`);
    } else {
      lines.push(`#${s.index} ${s.action} (${s.duration_ms}ms): ERR ${s.error?.code ?? "error"}: ${s.error?.message ?? ""}`);
    }
  }
  if (res.final_observe) {
    lines.push(
      `[FINAL OBSERVE] strategy: ${res.final_observe.strategy} (ax=${res.final_observe.ax_count}, ocr=${res.final_observe.ocr_count})\n${res.final_observe.compact}`
    );
  }
  return lines.join("\n");
}

export function formatScreenshotMetaCompact(
  shot: ScreenshotResult,
  snapshotId?: string
): string {
  const b = shot.logical_bounds;
  const header = [
    `screenshot: ${shot.width}x${shot.height} ${shot.mime_type}`,
    `bounds: [${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)}x${Math.round(b.height)}]`,
    snapshotId ? `snapshot_id: ${snapshotId}` : null,
    shot.marks ? `marks: ${shot.marks.length}` : null,
  ]
    .filter(Boolean)
    .join(" | ");

  if (!shot.marks || shot.marks.length === 0) return header;
  const lines = [header];
  for (const m of shot.marks) {
    lines.push(
      `${m.ref} [${m.source}] ${JSON.stringify(m.label)} @(${Math.round(m.center.x)},${Math.round(m.center.y)})`
    );
  }
  return lines.join("\n");
}

function isFatalBackgroundError(err: unknown): boolean {
  if (!(err instanceof HandsError)) return false;
  return (
    err.code === "emergency_stop" ||
    err.code === "permission_denied" ||
    err.code === "policy_blocked" ||
    err.code === "secure_field_refused" ||
    err.code === "timeout" ||
    err.code === "internal_error"
  );
}

const APP_ALIAS_GROUPS: string[][] = [
  ["safari", "safari浏览器"],
  ["notes", "备忘录"],
  ["calculator", "计算器"],
  ["finder", "访达"],
  ["wechat", "微信"],
  ["terminal", "终端"],
  ["system settings", "system preferences", "系统设置"],
  ["mail", "邮件"],
  ["calendar", "日历"],
  ["reminders", "提醒事项"],
  ["music", "音乐"],
  ["photos", "照片"],
  ["messages", "信息"],
  ["preview", "预览"],
  ["activity monitor", "活动监视器"],
  ["lark", "feishu", "飞书"],
];

function appNamesEquivalent(a: string, b: string): boolean {
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (!na || !nb) return false;
  if (na === nb) return true;
  for (const group of APP_ALIAS_GROUPS) {
    if (group.includes(na) && group.includes(nb)) return true;
  }
  return false;
}

export class HandsEngine {
  private bgPidInputSupported: boolean | null = null;
  private bgPidProbePromise: Promise<boolean> | null = null;

  constructor(
    private readonly driver: IDriverClient,
    private readonly snapshots: SnapshotStore,
    private readonly safety: SafetyPolicyEngine,
    private readonly telemetry: TelemetryStore = new TelemetryStore()
  ) {}

  public setDriverCapabilities(capabilities: string[]): void {
    this.bgPidInputSupported = capabilities.includes("background_pid_input");
  }

  public async supportsBackgroundPidInput(): Promise<boolean> {
    if (this.bgPidInputSupported !== null) return this.bgPidInputSupported;
    if (this.bgPidProbePromise) return this.bgPidProbePromise;
    this.bgPidProbePromise = this.driver
      .call<DriverHealth>("health")
      .then((h) => {
        const supported = Boolean(
          Array.isArray(h?.capabilities) && h.capabilities.includes("background_pid_input")
        );
        // Only cache on a valid health response (never permanently cache false on transient failure)
        if (h && Array.isArray(h.capabilities)) {
          this.bgPidInputSupported = supported;
        }
        return supported;
      })
      .catch(() => false)
      .finally(() => {
        this.bgPidProbePromise = null;
      });
    return this.bgPidProbePromise;
  }

  public async willUseBackgroundPid(
    preferBackground: boolean,
    target: { app?: string; pid?: number; window_id?: number },
    kind: "mouse" | "type" | "key" = "mouse"
  ): Promise<boolean> {
    return this.canUseBackgroundPid(preferBackground, target, kind);
  }

  private async canUseBackgroundPid(
    preferBackground: boolean,
    target: { app?: string; pid?: number; window_id?: number },
    kind: "mouse" | "type" | "key" = "mouse"
  ): Promise<boolean> {
    if (!preferBackground) return false;
    if (!target.app && !target.pid && !target.window_id) return false;
    if (dropsInactiveBackgroundPidEvents(target.app)) {
      // Safari WebKit accepts background navigation keys (e.g. PageDown) cleanly,
      // while mouse/scroll/typing on Safari & Qt apps (WPS/WeChat) require foreground or Tier-1 AX.
      if (!(kind === "key" && isSafariApp(target.app))) {
        return false;
      }
    }
    return this.supportsBackgroundPidInput();
  }

  private assertNotStopped(): void {
    if (this.telemetry.isEmergencyStopRequested()) {
      throw new HandsError({
        code: "emergency_stop",
        message: "Emergency stop engaged from Hands Live Console. Resume before continuing.",
        retryable: false,
      });
    }
  }

  public assertCanMutate(actionName: string): void {
    this.assertNotStopped();
    if (this.telemetry.isReadOnlyMode()) {
      throw new HandsError({
        code: "policy_blocked",
        message: `Blocked ${actionName}: Read-Only Observe Mode is enabled in Hands Live Console. Disable it in Safety & System to permit desktop input.`,
        retryable: false,
      });
    }
  }

  public assertAppAllowedWithRuntime(app?: string): void {
    this.safety.assertAppAllowed(app);
    if (!app) return;
    const scopeLock = this.telemetry.getTempAllowedApps();
    if (
      scopeLock.length > 0 &&
      !scopeLock.some((allowed) => appNamesEquivalent(app, allowed))
    ) {
      throw new HandsError({
        code: "policy_blocked",
        message: `Blocked app "${app}": App Scope Lock is active in Hands Live Console (allowed: ${scopeLock.join(", ")}).`,
        retryable: false,
      });
    }
  }

  private appMatchesFocus(
    expectedApp?: string,
    expectedPid?: number,
    state?: FocusState | null,
    expectedWindowId?: number
  ): boolean {
    if (!state) return false;
    // When both expectedPid and frontmost pid are known, enforce exact PID equality so
    // two processes sharing the same app name (e.g. dual Chrome instances) never conflate.
    if (expectedPid && typeof state.pid === "number") {
      if (state.pid !== expectedPid) return false;
      if (
        expectedWindowId &&
        typeof state.window_id === "number" &&
        state.window_id !== expectedWindowId
      ) {
        return false;
      }
      return true;
    }
    if (expectedWindowId && typeof state.window_id === "number") {
      return state.window_id === expectedWindowId;
    }
    if (expectedApp && state.app) {
      return appNamesEquivalent(expectedApp, state.app);
    }
    return false;
  }

  /**
   * Ensures the target desktop app/window is genuinely frontmost before posting
   * foreground clicks, typing, hotkeys, scrolls, or drags.
   * Aborts with `focus_mismatch` if activation fails so input is NEVER typed
   * accidentally into Antigravity's own chat input or another foreground window.
   */
  public async ensureTargetFocused(target: {
    app?: string;
    pid?: number;
    window_id?: number;
  }): Promise<void> {
    if (!target.app && !target.pid && !target.window_id) return;

    const before = await this.driver
      .call<FocusState>("capture_focus_state")
      .catch(() => null);
    const beforeValid = Boolean(before && (before.app || typeof before.pid === "number"));
    // When an explicit window_id is targeted, only skip focus_app if we can confirm that
    // exact window_id (not merely another window/process of the same app name) is frontmost.
    const windowConfirmed =
      !target.window_id ||
      (typeof before?.window_id === "number" && before.window_id === target.window_id);
    if (
      beforeValid &&
      windowConfirmed &&
      this.appMatchesFocus(target.app, target.pid, before, target.window_id)
    ) {
      if (before?.app) this.assertAppAllowedWithRuntime(before.app);
      return;
    }

    let focusRes: FocusAppResult | null = null;
    try {
      focusRes = await this.driver.call<FocusAppResult>("focus_app", {
        pid: target.pid || undefined,
        app: target.pid ? undefined : target.app,
        window_id: target.window_id,
        launch: false,
      });
    } catch (err) {
      if (err instanceof HandsError && err.code === "emergency_stop") {
        throw err;
      }
      throw new HandsError({
        code: "focus_mismatch",
        message: `Refused input: could not bring "${target.app ?? `window #${target.window_id}`}" to the foreground (${err instanceof Error ? err.message : String(err)}).`,
        retryable: true,
      });
    }

    await sleep(80);

    if (!focusRes || focusRes.ok === false || focusRes.is_frontmost === false) {
      throw new HandsError({
        code: "focus_mismatch",
        message: `Refused input: target "${target.app ?? focusRes?.app ?? "window"}"${target.window_id ? ` (#${target.window_id})` : ""} did not become frontmost. Aborted to prevent sending input to the wrong app.`,
        retryable: true,
      });
    }
    if (focusRes.app) {
      this.assertAppAllowedWithRuntime(focusRes.app);
    }

    let after = await this.driver
      .call<FocusState>("capture_focus_state")
      .catch(() => null);
    let afterValid = Boolean(after && (after.app || typeof after.pid === "number"));
    // Fail closed if driver supported capture_focus_state before focus_app but failed after.
    if (!afterValid && beforeValid) {
      throw new HandsError({
        code: "focus_mismatch",
        message: `Refused input: could not verify frontmost window after focusing "${focusRes.app ?? target.app ?? "window"}".`,
        retryable: true,
      });
    }
    if (afterValid && after) {
      if (after.app) this.assertAppAllowedWithRuntime(after.app);
      const expectedApp = focusRes.app ?? target.app;
      const expectedPid = focusRes.pid ?? target.pid;
      // Only enforce exact window_id when the caller explicitly requested one (prevents
      // false mismatches when focus_app picks largest-area window while z-order is another
      // window/sheet of the exact same PID).
      const explicitWin = target.window_id;
      const expectedWin = explicitWin ? (focusRes.window_id ?? explicitWin) : undefined;
      if (!this.appMatchesFocus(expectedApp, expectedPid, after, expectedWin)) {
        // Retry once when same PID is already frontmost (macOS window raise can lag 1 frame)
        if (expectedPid && after.pid === expectedPid && expectedWin) {
          await this.driver
            .call<FocusAppResult>("focus_app", {
              pid: expectedPid,
              window_id: expectedWin,
              launch: false,
            })
            .catch(() => null);
          await sleep(90);
          after = await this.driver.call<FocusState>("capture_focus_state").catch(() => after);
          afterValid = Boolean(after && (after.app || typeof after.pid === "number"));
        }
        if (afterValid && after && !this.appMatchesFocus(expectedApp, expectedPid, after, expectedWin)) {
          // If the exact same PID is genuinely frontmost and focus_app confirmed activation,
          // a remaining window_id difference (e.g. attached sheet/modal/popover/PiP) still
          // belongs to the target process — do NOT reject when PIDs match and app matches.
          const samePidActive = Boolean(
            expectedPid &&
              typeof after.pid === "number" &&
              after.pid === expectedPid &&
              focusRes.is_frontmost === true
          );
          if (!samePidActive) {
            throw new HandsError({
              code: "focus_mismatch",
              message: `Refused input: expected "${expectedApp ?? `pid:${expectedPid}`}"${expectedPid ? ` (pid ${expectedPid}${expectedWin ? `, #${expectedWin}` : ""})` : expectedWin ? ` (#${expectedWin})` : ""} to be frontmost, but "${after.app ?? `pid:${after.pid}`}"${typeof after.pid === "number" ? ` (pid ${after.pid}${typeof after.window_id === "number" ? `, #${after.window_id}` : ""})` : ""} is active. Aborted to avoid typing or clicking into the wrong app.`,
              retryable: true,
            });
          }
        }
      }
    }
  }

  public async takeSnapshot(params: {
    app?: string;
    window_id?: number;
    max_depth?: number;
    max_nodes?: number;
    include_menubar?: boolean;
  }): Promise<StoredSnapshot> {
    this.assertAppAllowedWithRuntime(params.app);
    const raw = await this.driver.call<AxSnapshotResult>("ax_snapshot", params);
    this.assertAppAllowedWithRuntime(raw.app);
    const sanitized = this.safety.sanitizeSnapshot(raw);
    return this.snapshots.save(sanitized, "ax");
  }

  /**
   * Smart hybrid observer:
   * - mode="auto" (default): reads AX tree first; if AX is unavailable or sparse (< min_ax_nodes),
   *   automatically merges native offline Chinese/English OCR marks (@m1..@mN).
   * - mode="ax": AX tree only (fastest).
   * - mode="ocr": native OCR only (best for known canvas/Qt apps).
   * - mode="both" (or include_ocr=true): always merges AX + OCR.
   */
  public async observe(params: {
    app?: string;
    window_id?: number;
    mode?: ObserveMode;
    include_ocr?: boolean;
    min_ax_nodes?: number;
    max_depth?: number;
    max_nodes?: number;
    languages?: string[];
  }): Promise<ObserveResult> {
    const start = Date.now();
    this.assertAppAllowedWithRuntime(params.app);
    const mode: ObserveMode =
      params.mode ?? (params.include_ocr ? "both" : "auto");
    const minAx = params.min_ax_nodes ?? 5;
    let axRaw: AxSnapshotResult | null = null;

    if (mode !== "ocr") {
      try {
        const raw = await this.driver.call<AxSnapshotResult>("ax_snapshot", {
          app: params.app,
          window_id: params.window_id,
          max_depth: params.max_depth ?? 20,
          max_nodes: params.max_nodes ?? 200,
        });
        this.assertAppAllowedWithRuntime(raw.app);
        axRaw = this.safety.sanitizeSnapshot(raw);
      } catch (err) {
        if (
          mode === "ax" ||
          (err instanceof HandsError &&
            (err.code === "policy_blocked" ||
              err.code === "permission_denied" ||
              err.code === "emergency_stop"))
        ) {
          throw err;
        }
      }
    }

    const axCount = axRaw?.nodes.length ?? 0;
    const needsOcr =
      mode === "ocr" ||
      mode === "both" ||
      (mode === "auto" && (!axRaw || axCount < minAx));

    if (!needsOcr && axRaw) {
      const saved = this.snapshots.save(axRaw, "ax");
      this.telemetry.recordEvent({
        tool: "hands_observe",
        mode: "observe",
        app: saved.app,
        window_title: saved.window_title,
        window_id: saved.window_id,
        summary: `ax (${axCount} nodes)`,
        duration_ms: Date.now() - start,
        ok: true,
      });
      return {
        snapshot_id: saved.snapshot_id,
        strategy: "ax",
        app: saved.app,
        window_id: saved.window_id,
        window_title: saved.window_title,
        window_bounds: saved.window_bounds,
        ax_count: axCount,
        ocr_count: 0,
        nodes: saved.nodes,
        compact: SnapshotStore.formatCompact(saved),
      };
    }

    let ocrRes: OcrResult | null = null;
    try {
      ocrRes = await this.driver.call<OcrResult>("ocr", {
        app: axRaw?.app ?? params.app,
        window_id: axRaw?.window_id ?? params.window_id,
        languages: params.languages ?? ["zh-Hans", "zh-Hant", "en-US"],
      });
      if (ocrRes.app) {
        this.assertAppAllowedWithRuntime(ocrRes.app);
      }
    } catch (err) {
      if (
        !axRaw ||
        mode === "ocr" ||
        (err instanceof HandsError &&
          (err.code === "window_not_visible" ||
            err.code === "emergency_stop" ||
            err.code === "permission_denied" ||
            err.code === "policy_blocked"))
      ) {
        throw err;
      }
    }

    const base: AxSnapshotResult = axRaw ?? {
      app: ocrRes?.app ?? params.app ?? "Desktop",
      pid: 0,
      window_id: ocrRes?.window_id ?? params.window_id,
      window_title: ocrRes?.app ?? params.app ?? "Desktop",
      nodes: [],
      truncated: false,
    };

    const merged = ocrRes
      ? this.snapshots.mergeOcrLines(base, ocrRes.lines, axRaw ? "both" : "ocr")
      : this.snapshots.save(base, "ax");
    const ocrCount = Math.max(0, merged.nodes.length - axCount);

    const strategy = axRaw && ocrCount > 0 ? "ax+ocr" : axRaw ? "ax" : "ocr";
    const observeDuration = Date.now() - start;
    const anomalies: AnomalyCode[] = [];
    if (mode === "auto" && axCount === 0 && ocrCount > 0) {
      anomalies.push("ax_fallback_ocr");
    }
    if (
      ocrRes?.capture_backend === "screencapture" ||
      ocrRes?.sck_timed_out === true
    ) {
      anomalies.push("capture_degraded");
    }
    this.telemetry.recordEvent({
      tool: "hands_observe",
      mode: "observe",
      app: merged.app,
      window_title: merged.window_title,
      window_id: merged.window_id,
      summary: `${strategy} (ax=${axCount}, ocr=${ocrCount})${ocrRes?.capture_backend === "screencapture" ? " [cli-fallback]" : ""}`,
      duration_ms: observeDuration,
      ok: true,
      anomalies: anomalies.length > 0 ? anomalies : undefined,
      meta: {
        strategy,
        ax_count: axCount,
        ocr_count: ocrCount,
        ...(ocrRes?.capture_backend ? { capture_backend: ocrRes.capture_backend } : {}),
        ...(ocrRes?.sck_timed_out ? { sck_timed_out: true } : {}),
      },
    });

    return {
      snapshot_id: merged.snapshot_id,
      strategy,
      app: merged.app,
      window_id: merged.window_id,
      window_title: merged.window_title,
      window_bounds: merged.window_bounds,
      ax_count: axCount,
      ocr_count: ocrCount,
      nodes: merged.nodes,
      compact: SnapshotStore.formatCompact(merged),
    };
  }

  public async takeScreenshot(params: {
    app?: string;
    window_id?: number;
    max_width?: number;
    format?: "png" | "jpeg";
    annotate?: boolean;
    languages?: string[];
  }): Promise<{ shot: ScreenshotResult; snapshot_id?: string }> {
    const start = Date.now();
    this.assertAppAllowedWithRuntime(params.app);
    const shot = await this.driver.call<ScreenshotResult>("screenshot", {
      app: params.app,
      window_id: params.window_id,
      max_width: params.max_width ?? 1024,
      format: params.format ?? "jpeg",
      annotate: params.annotate ?? false,
      languages: params.languages ?? ["zh-Hans", "zh-Hant", "en-US"],
    });
    if (shot.app) {
      this.assertAppAllowedWithRuntime(shot.app);
    }

    let snapshotId: string | undefined;
    if (params.annotate) {
      const marks = shot.marks ?? [];
      const saved = this.snapshots.saveMarks({
        app: shot.app ?? params.app ?? "Desktop",
        window_id: shot.window_id ?? params.window_id,
        window_bounds: shot.logical_bounds,
        marks,
      });
      if (marks.length > 0) {
        snapshotId = saved.snapshot_id;
      }
    }

    const appName = shot.app ?? params.app ?? "Desktop";
    this.telemetry.recordFrame(
      {
        app: appName,
        window_title: appName,
        mime_type: shot.mime_type,
        width: shot.width,
        height: shot.height,
        logical_bounds: shot.logical_bounds,
        annotated: Boolean(params.annotate),
        marks_count: shot.marks?.length ?? 0,
      },
      shot.data_base64
    );
    const shotDuration = Date.now() - start;
    const captureDegraded =
      shot.capture_backend === "screencapture" ||
      shot.sck_timed_out === true ||
      (!params.annotate && shotDuration > 1200);
    this.telemetry.recordEvent({
      tool: "hands_screenshot",
      mode: "observe",
      app: appName,
      window_id: shot.window_id ?? params.window_id,
      summary: `${shot.width}x${shot.height}${params.annotate ? ` · SoM ${shot.marks?.length ?? 0} marks` : ""}${shot.capture_backend === "screencapture" ? " [cli-fallback]" : ""}`,
      duration_ms: shotDuration,
      ok: true,
      anomalies: captureDegraded ? ["capture_degraded"] : undefined,
      meta: {
        ...(shot.capture_backend ? { capture_backend: shot.capture_backend } : {}),
        ...(shot.sck_timed_out ? { sck_timed_out: true } : {}),
      },
    });

    return { shot, snapshot_id: snapshotId };
  }

  public async clickTarget(params: {
    ref?: string;
    snapshot_id?: string;
    app?: string;
    pid?: number;
    window_id?: number;
    label?: string;
    role?: string;
    ocr_text?: string;
    exclude_text?: string;
    x?: number;
    y?: number;
    button?: "left" | "right";
    click_count?: number;
    prefer_background?: boolean;
    allow_destructive?: boolean;
    restore_cursor?: boolean;
  }): Promise<{
    method: string;
    delivery?: string;
    x?: number;
    y?: number;
    ref?: string;
    matched_text?: string;
  }> {
    this.assertCanMutate("click");
    const start = Date.now();
    const button = params.button ?? "left";
    const clickCount = params.click_count ?? 1;
    const preferBg = params.prefer_background ?? true;

    const tryBackgroundClick = async (
      pt: { x: number; y: number },
      target: { app?: string; pid?: number; window_id?: number }
    ): Promise<string | null> => {
      if (!(await this.canUseBackgroundPid(preferBg, target))) return null;
      try {
        const res = await this.driver.call<{ ok?: boolean; delivery?: string }>("click", {
          x: pt.x,
          y: pt.y,
          button,
          click_count: clickCount,
          background: true,
          pid: target.pid || undefined,
          app: target.app,
          window_id: target.window_id,
        });
        return res?.delivery ?? "background_pid";
      } catch (err) {
        if (isFatalBackgroundError(err)) {
          throw err;
        }
        return null;
      }
    };

    if (params.ocr_text) {
      this.assertAppAllowedWithRuntime(params.app);
      const ocr = await this.driver.call<OcrResult>("ocr", {
        app: params.app,
        window_id: params.window_id,
        languages: ["zh-Hans", "zh-Hant", "en-US"],
      });
      if (ocr.app) {
        this.assertAppAllowedWithRuntime(ocr.app);
      }
      const hit = pickBestOcrLine(ocr.lines, params.ocr_text, {
        exclude: params.exclude_text,
      });
      if (!hit) {
        throw new HandsError({
          code: "element_not_found",
          message: `OCR could not find text "${params.ocr_text}" in ${params.app ?? "target window"}.`,
          retryable: true,
        });
      }
      this.safety.assertTextTargetAllowed(params.ocr_text, {
        allowDestructive: params.allow_destructive,
      });
      this.safety.assertTextTargetAllowed(hit.text, {
        allowDestructive: params.allow_destructive,
      });
      const ocrTarget = {
        app: ocr.app ?? params.app,
        pid: params.pid,
        window_id: ocr.window_id ?? params.window_id,
      };
      const bgDelivery = await tryBackgroundClick(hit.center, ocrTarget);
      if (bgDelivery) {
        this.telemetry.recordEvent({
          tool: clickCount === 2 ? "hands_double_click" : "hands_click",
          mode: "background",
          app: ocrTarget.app,
          window_id: ocrTarget.window_id,
          summary: `BG PID OCR "${hit.text.slice(0, 48)}" @(${Math.round(hit.center.x)},${Math.round(hit.center.y)})`,
          duration_ms: Date.now() - start,
          ok: true,
          click_point: { x: hit.center.x, y: hit.center.y },
        });
        return {
          method: "background_ocr_click",
          delivery: bgDelivery,
          x: hit.center.x,
          y: hit.center.y,
          matched_text: hit.text,
        };
      }
      await this.ensureTargetFocused(ocrTarget);
      await this.driver.call("click", {
        x: hit.center.x,
        y: hit.center.y,
        button,
        click_count: clickCount,
        restore_cursor: params.restore_cursor ?? false,
      });
      this.telemetry.recordEvent({
        tool: clickCount === 2 ? "hands_double_click" : "hands_click",
        mode: "foreground",
        app: ocrTarget.app,
        window_id: ocrTarget.window_id,
        summary: `ocr "${hit.text.slice(0, 48)}" @(${Math.round(hit.center.x)},${Math.round(hit.center.y)})`,
        duration_ms: Date.now() - start,
        ok: true,
        click_point: { x: hit.center.x, y: hit.center.y },
      });
      return {
        method: "ocr_click",
        delivery: "foreground",
        x: hit.center.x,
        y: hit.center.y,
        matched_text: hit.text,
      };
    }

    let resolvedNode: AxNode | null = null;
    let resolvedSnap: StoredSnapshot | null = null;

    if (params.ref) {
      const res = this.snapshots.resolveRef(params.ref, params.snapshot_id);
      resolvedSnap = res.snapshot;
      resolvedNode = res.node;
    } else if (params.label || params.role) {
      resolvedSnap = await this.takeSnapshot({
        app: params.app,
        window_id: params.window_id,
      });
      resolvedNode = this.snapshots.findSemantic(resolvedSnap, {
        app: params.app,
        window_id: params.window_id,
        label: params.label,
        role: params.role,
      });
      if (!resolvedNode) {
        throw new HandsError({
          code: "element_not_found",
          message: `Could not find element matching label="${params.label ?? ""}" role="${params.role ?? ""}" in ${resolvedSnap.app}.`,
          retryable: true,
        });
      }
    }

    if (resolvedNode && resolvedSnap) {
      this.assertAppAllowedWithRuntime(resolvedSnap.app);
      this.safety.assertElementAllowed(resolvedNode, {
        allowDestructive: params.allow_destructive,
      });

      const canBackgroundPress =
        preferBg &&
        (!isWebBrowserApp(resolvedSnap.app) || isSafariApp(resolvedSnap.app)) &&
        button === "left" &&
        clickCount === 1 &&
        resolvedNode.path.length > 0 &&
        resolvedNode.actions.some(
          (a) => a === "AXPress" || a === "invoke" || a === "press"
        );

      if (canBackgroundPress) {
        try {
          await this.driver.call("ax_action", {
            pid: resolvedSnap.pid,
            window_id: resolvedSnap.window_id,
            path: resolvedNode.path,
            action: "press",
          });
          this.telemetry.recordEvent({
            tool: "hands_click",
            mode: "background",
            app: resolvedSnap.app,
            window_title: resolvedSnap.window_title,
            window_id: resolvedSnap.window_id,
            summary: `BG AXPress ${resolvedNode.ref} (${resolvedNode.label || resolvedNode.role})`,
            duration_ms: Date.now() - start,
            ok: true,
          });
          return {
            method: "background_ax_press",
            delivery: "background_ax",
            ref: resolvedNode.ref,
          };
        } catch (err) {
          if (isFatalBackgroundError(err)) {
            throw err;
          }
        }
      }

      const pt = centerOf(resolvedNode.bounds);
      const snapTarget = {
        pid: resolvedSnap.pid || undefined,
        app: resolvedSnap.app,
        window_id: resolvedSnap.window_id,
      };
      const bgDelivery = await tryBackgroundClick(pt, snapTarget);
      if (bgDelivery) {
        const bgMethod =
          resolvedNode.role === "OCRText" ? "background_som_click" : "background_pid_click";
        this.telemetry.recordEvent({
          tool: clickCount === 2 ? "hands_double_click" : "hands_click",
          mode: "background",
          app: resolvedSnap.app,
          window_title: resolvedSnap.window_title,
          window_id: resolvedSnap.window_id,
          summary: `BG PID Click ${resolvedNode.ref} (${resolvedNode.label || resolvedNode.role}) @(${pt.x},${pt.y})`,
          duration_ms: Date.now() - start,
          ok: true,
          click_point: pt,
        });
        return {
          method: bgMethod,
          delivery: bgDelivery,
          x: pt.x,
          y: pt.y,
          ref: resolvedNode.ref,
        };
      }

      await this.ensureTargetFocused(snapTarget);
      await this.driver.call("click", {
        x: pt.x,
        y: pt.y,
        button,
        click_count: clickCount,
        restore_cursor: params.restore_cursor ?? false,
      });
      const method = resolvedNode.role === "OCRText" ? "som_ocr_click" : "synthetic_click";
      this.telemetry.recordEvent({
        tool: clickCount === 2 ? "hands_double_click" : "hands_click",
        mode: "foreground",
        app: resolvedSnap.app,
        window_title: resolvedSnap.window_title,
        window_id: resolvedSnap.window_id,
        summary: `${method} ${resolvedNode.ref} (${resolvedNode.label || resolvedNode.role}) @(${pt.x},${pt.y})`,
        duration_ms: Date.now() - start,
        ok: true,
        click_point: pt,
      });
      return {
        method,
        delivery: "foreground",
        x: pt.x,
        y: pt.y,
        ref: resolvedNode.ref,
      };
    }

    if (params.x === undefined || params.y === undefined) {
      throw new HandsError({
        code: "element_not_found",
        message: "Provide ref, semantic (label/role), ocr_text, or (x, y) coordinates to click.",
        retryable: false,
      });
    }

    this.assertAppAllowedWithRuntime(params.app);
    const coordTarget = {
      app: params.app,
      pid: params.pid,
      window_id: params.window_id,
    };
    const bgDelivery = await tryBackgroundClick({ x: params.x, y: params.y }, coordTarget);
    if (bgDelivery) {
      this.telemetry.recordEvent({
        tool: clickCount === 2 ? "hands_double_click" : "hands_click",
        mode: "background",
        app: params.app,
        window_id: params.window_id,
        summary: `BG PID Click @(${params.x},${params.y})`,
        duration_ms: Date.now() - start,
        ok: true,
        click_point: { x: params.x, y: params.y },
      });
      return {
        method: "background_pid_click",
        delivery: bgDelivery,
        x: params.x,
        y: params.y,
      };
    }

    await this.ensureTargetFocused(coordTarget);
    await this.driver.call("click", {
      x: params.x,
      y: params.y,
      button,
      click_count: clickCount,
      restore_cursor: params.restore_cursor ?? false,
    });
    this.telemetry.recordEvent({
      tool: clickCount === 2 ? "hands_double_click" : "hands_click",
      mode: "foreground",
      app: params.app,
      window_id: params.window_id,
      summary: `click @(${params.x},${params.y})`,
      duration_ms: Date.now() - start,
      ok: true,
      click_point: { x: params.x, y: params.y },
    });
    return { method: "synthetic_click", delivery: "foreground", x: params.x, y: params.y };
  }

  public async typeText(params: {
    text: string;
    ref?: string;
    snapshot_id?: string;
    app?: string;
    pid?: number;
    window_id?: number;
    label?: string;
    role?: string;
    clear_first?: boolean;
    method?: "auto" | "clipboard" | "keystrokes";
    prefer_background?: boolean;
  }): Promise<{ method: string; delivery?: string; length: number; ref?: string }> {
    this.assertCanMutate("type_text");
    const start = Date.now();
    const preferBg = params.prefer_background ?? true;
    let resolvedNode: AxNode | null = null;
    let resolvedSnap: StoredSnapshot | null = null;

    if (params.ref) {
      const res = this.snapshots.resolveRef(params.ref, params.snapshot_id);
      resolvedSnap = res.snapshot;
      resolvedNode = res.node;
    } else if (params.label || params.role) {
      resolvedSnap = await this.takeSnapshot({
        app: params.app,
        window_id: params.window_id,
      });
      resolvedNode = this.snapshots.findSemantic(resolvedSnap, {
        app: params.app,
        window_id: params.window_id,
        label: params.label,
        role: params.role,
      });
      if (!resolvedNode) {
        throw new HandsError({
          code: "element_not_found",
          message: `Could not find text element matching label="${params.label ?? ""}" role="${params.role ?? ""}".`,
          retryable: true,
        });
      }
    }

    const targetApp = resolvedSnap?.app ?? params.app;
    const targetPid = (resolvedSnap?.pid || undefined) ?? params.pid;
    const targetWindowId = resolvedSnap?.window_id ?? params.window_id;

    if (resolvedNode && resolvedSnap) {
      this.assertAppAllowedWithRuntime(resolvedSnap.app);
      this.safety.assertElementAllowed(resolvedNode, { isWrite: true });

      const supportsSetValue =
        preferBg &&
        !isWebBrowserApp(resolvedSnap.app) &&
        resolvedNode.path.length > 0 &&
        resolvedNode.actions.some(
          (a) => a === "AXSetValue" || a === "set_value"
        );

      if (supportsSetValue) {
        try {
          await this.driver.call("ax_action", {
            pid: resolvedSnap.pid,
            window_id: resolvedSnap.window_id,
            path: resolvedNode.path,
            action: "set_value",
            value: params.text,
          });
          this.telemetry.recordEvent({
            tool: "hands_type_text",
            mode: "background",
            app: resolvedSnap.app,
            window_title: resolvedSnap.window_title,
            window_id: resolvedSnap.window_id,
            summary: `BG AXSetValue ${resolvedNode.ref} (${params.text.length} chars)`,
            duration_ms: Date.now() - start,
            ok: true,
          });
          return {
            method: "background_ax_set_value",
            delivery: "background_ax",
            length: params.text.length,
            ref: resolvedNode.ref,
          };
        } catch (err) {
          if (isFatalBackgroundError(err)) {
            throw err;
          }
        }
      }
    } else {
      this.assertAppAllowedWithRuntime(params.app);
    }

    // Tier 2: Background Zero-Focus Unicode Typing via CGEventPostToPid.
    // Skip only when explicit clipboard paste was requested or when sending astral emoji
    // (e.g. surrogate pairs) to Chromium where lossless clipboard paste is required.
    const browserAstralFallback =
      isWebBrowserApp(targetApp) && hasAstralUnicode(params.text);
    const canBgType =
      params.method !== "clipboard" &&
      !browserAstralFallback &&
      (await this.canUseBackgroundPid(
        preferBg,
        {
          app: targetApp,
          pid: targetPid,
          window_id: targetWindowId,
        },
        "type"
      ));

    if (canBgType) {
      try {
        if (resolvedNode) {
          const pt = centerOf(resolvedNode.bounds);
          await this.driver.call("click", {
            x: pt.x,
            y: pt.y,
            button: "left",
            click_count: 1,
            background: true,
            pid: targetPid,
            app: targetApp,
            window_id: targetWindowId,
          });
          await sleep(60);
        }
        const typeTimeoutMs = Math.max(20_000, Math.min(120_000, 15_000 + params.text.length * 12));
        const res = await this.driver.call<{ ok?: boolean; delivery?: string }>(
          "type_text",
          {
            text: params.text,
            method: params.method ?? "auto",
            clear_first: params.clear_first ?? false,
            background: true,
            pid: targetPid,
            app: targetApp,
            window_id: targetWindowId,
          },
          typeTimeoutMs
        );
        this.telemetry.recordEvent({
          tool: "hands_type_text",
          mode: "background",
          app: targetApp,
          window_title: resolvedSnap?.window_title,
          window_id: targetWindowId,
          summary: `BG PID Type (${params.text.length} chars)`,
          duration_ms: Date.now() - start,
          ok: true,
        });
        return {
          method: "background_pid_type",
          delivery: res?.delivery ?? "background_pid",
          length: params.text.length,
          ref: resolvedNode?.ref,
        };
      } catch (err) {
        if (isFatalBackgroundError(err)) {
          throw err;
        }
      }
    }

    // Tier 3: Foreground fallback with strict focus_mismatch guard + lossless clipboard
    await this.ensureTargetFocused({
      pid: targetPid,
      app: targetApp,
      window_id: targetWindowId,
    });
    if (resolvedNode) {
      const pt = centerOf(resolvedNode.bounds);
      await this.driver.call("click", { x: pt.x, y: pt.y, button: "left", click_count: 1 });
      await sleep(60);
    }

    const fgTypeTimeoutMs = Math.max(20_000, Math.min(120_000, 15_000 + params.text.length * 12));
    await this.driver.call(
      "type_text",
      {
        text: params.text,
        method: params.method ?? "auto",
        clear_first: params.clear_first ?? false,
      },
      fgTypeTimeoutMs
    );

    this.telemetry.recordEvent({
      tool: "hands_type_text",
      mode: "foreground",
      app: targetApp,
      window_id: targetWindowId,
      summary: `Typed ${params.text.length} chars (${params.method ?? "auto"})`,
      duration_ms: Date.now() - start,
      ok: true,
    });

    return {
      method: params.method ?? "auto",
      delivery: "foreground",
      length: params.text.length,
      ref: resolvedNode?.ref,
    };
  }

  public async pressKeyOrChord(params: {
    app?: string;
    pid?: number;
    window_id?: number;
    key?: string;
    keys?: string[];
    modifiers?: string[];
    repeat?: number;
    delay_ms?: number;
    prefer_background?: boolean;
  }): Promise<unknown> {
    this.assertCanMutate("key");
    if (params.app) this.assertAppAllowedWithRuntime(params.app);
    const start = Date.now();
    const repeat = params.repeat ?? 1;
    const delay_ms = params.delay_ms ?? 35;
    const preferBg = params.prefer_background ?? true;
    const target = { app: params.app, pid: params.pid, window_id: params.window_id };
    const useBg = await this.canUseBackgroundPid(preferBg, target, "key");

    const runDriverKey = async (bg: boolean) => {
      const bgParams = bg
        ? { background: true, app: target.app, pid: target.pid, window_id: target.window_id }
        : {};
      if (params.keys && params.keys.length > 0) {
        return params.keys.length === 1
          ? this.driver.call("press_key", {
              key: params.keys[0],
              modifiers: params.modifiers ?? [],
              repeat,
              delay_ms,
              ...bgParams,
            })
          : this.driver.call("hotkey", {
              keys: params.keys,
              repeat,
              delay_ms,
              ...bgParams,
            });
      }
      if (!params.key) {
        throw new HandsError({
          code: "internal_error",
          message: "Provide either `key` (single key) or `keys` (shortcut chord).",
        });
      }
      return this.driver.call("press_key", {
        key: params.key,
        modifiers: params.modifiers ?? [],
        repeat,
        delay_ms,
        ...bgParams,
      });
    };

    const keyLabel =
      params.keys && params.keys.length > 0 ? params.keys.join("+") : (params.key ?? "");

    if (useBg) {
      try {
        const res = await runDriverKey(true);
        this.telemetry.recordEvent({
          tool: "hands_key",
          mode: "background",
          app: params.app,
          window_id: params.window_id,
          summary: `BG PID Key ${keyLabel}${repeat > 1 ? ` ×${repeat}` : ""}`,
          duration_ms: Date.now() - start,
          ok: true,
        });
        return res;
      } catch (err) {
        if (isFatalBackgroundError(err)) {
          throw err;
        }
      }
    }

    await this.ensureTargetFocused(target);
    const res = await runDriverKey(false);
    this.telemetry.recordEvent({
      tool: "hands_key",
      mode: "foreground",
      app: params.app,
      window_id: params.window_id,
      summary: `${keyLabel}${repeat > 1 ? ` ×${repeat}` : ""}`,
      duration_ms: Date.now() - start,
      ok: true,
    });
    return res;
  }

  public async scrollTarget(params: {
    app?: string;
    pid?: number;
    window_id?: number;
    x: number;
    y: number;
    delta_x?: number;
    delta_y?: number;
    repeat?: number;
    delay_ms?: number;
    prefer_background?: boolean;
  }): Promise<unknown> {
    this.assertCanMutate("scroll");
    if (params.app) this.assertAppAllowedWithRuntime(params.app);
    const start = Date.now();
    const repeat = params.repeat ?? 1;
    const delta_y = params.delta_y ?? -120;
    const preferBg = params.prefer_background ?? true;
    const target = { app: params.app, pid: params.pid, window_id: params.window_id };

    if (await this.canUseBackgroundPid(preferBg, target)) {
      try {
        const res = await this.driver.call("scroll", {
          x: params.x,
          y: params.y,
          delta_x: params.delta_x ?? 0,
          delta_y,
          repeat,
          delay_ms: params.delay_ms ?? 35,
          background: true,
          app: target.app,
          pid: target.pid,
          window_id: target.window_id,
        });
        this.telemetry.recordEvent({
          tool: "hands_scroll",
          mode: "background",
          app: params.app,
          window_id: params.window_id,
          summary: `BG PID Scroll (${params.delta_x ?? 0},${delta_y})${repeat > 1 ? ` ×${repeat}` : ""}`,
          duration_ms: Date.now() - start,
          ok: true,
        });
        return res;
      } catch (err) {
        if (isFatalBackgroundError(err)) {
          throw err;
        }
      }
    }

    await this.ensureTargetFocused(target);
    const res = await this.driver.call("scroll", {
      x: params.x,
      y: params.y,
      delta_x: params.delta_x ?? 0,
      delta_y,
      repeat,
      delay_ms: params.delay_ms ?? 35,
    });
    this.telemetry.recordEvent({
      tool: "hands_scroll",
      mode: "foreground",
      app: params.app,
      window_id: params.window_id,
      summary: `scroll (${params.delta_x ?? 0},${delta_y})${repeat > 1 ? ` ×${repeat}` : ""}`,
      duration_ms: Date.now() - start,
      ok: true,
    });
    return res;
  }

  public async dragTarget(params: {
    app?: string;
    pid?: number;
    window_id?: number;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    duration_ms?: number;
    prefer_background?: boolean;
  }): Promise<unknown> {
    this.assertCanMutate("drag");
    if (params.app) this.assertAppAllowedWithRuntime(params.app);
    const start = Date.now();
    const preferBg = params.prefer_background ?? true;
    const target = { app: params.app, pid: params.pid, window_id: params.window_id };

    if (await this.canUseBackgroundPid(preferBg, target)) {
      try {
        const res = await this.driver.call("drag", {
          x1: params.x1,
          y1: params.y1,
          x2: params.x2,
          y2: params.y2,
          duration_ms: params.duration_ms ?? 250,
          background: true,
          app: target.app,
          pid: target.pid,
          window_id: target.window_id,
        });
        this.telemetry.recordEvent({
          tool: "hands_drag",
          mode: "background",
          app: params.app,
          window_id: params.window_id,
          summary: `BG PID Drag (${Math.round(params.x1)},${Math.round(params.y1)})→(${Math.round(params.x2)},${Math.round(params.y2)})`,
          duration_ms: Date.now() - start,
          ok: true,
        });
        return res;
      } catch (err) {
        if (isFatalBackgroundError(err)) {
          throw err;
        }
      }
    }

    await this.ensureTargetFocused(target);
    const res = await this.driver.call("drag", {
      x1: params.x1,
      y1: params.y1,
      x2: params.x2,
      y2: params.y2,
      duration_ms: params.duration_ms ?? 250,
    });
    this.telemetry.recordEvent({
      tool: "hands_drag",
      mode: "foreground",
      app: params.app,
      window_id: params.window_id,
      summary: `drag (${Math.round(params.x1)},${Math.round(params.y1)})→(${Math.round(params.x2)},${Math.round(params.y2)})`,
      duration_ms: Date.now() - start,
      ok: true,
    });
    return res;
  }

  public async waitFor(params: {
    app?: string;
    window_id?: number;
    label?: string;
    role?: string;
    ocr_text?: string;
    timeout_ms?: number;
    poll_ms?: number;
    signal?: AbortSignal;
  }): Promise<{ matched: boolean; elapsed_ms: number; snapshot_id?: string; ref?: string; ocr_match?: unknown }> {
    const hasSelector = Boolean(
      (typeof params.ocr_text === "string" && params.ocr_text.trim()) ||
        (typeof params.label === "string" && params.label.trim()) ||
        (typeof params.role === "string" && params.role.trim())
    );
    if (!hasSelector) {
      throw new HandsError({
        code: "internal_error",
        message: "wait_for requires at least one of ocr_text, label, or role.",
        retryable: false,
      });
    }
    const rawTimeout = params.timeout_ms ?? 8000;
    const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(0, Math.min(120_000, rawTimeout)) : 8000;
    const pollMs = Math.max(150, Math.min(10_000, params.poll_ms ?? 350));
    const start = Date.now();

    while (Date.now() - start <= timeoutMs) {
      this.assertNotStopped();
      if (params.signal?.aborted) {
        throw new HandsError({
          code: "timeout",
          message: "wait_for aborted because parent script timed out.",
          retryable: true,
        });
      }
      if (params.ocr_text) {
        this.assertAppAllowedWithRuntime(params.app);
        const ocr = await this.driver.call<OcrResult>("ocr", {
          app: params.app,
          window_id: params.window_id,
          languages: ["zh-Hans", "zh-Hant", "en-US"],
        });
        if (ocr.app) this.assertAppAllowedWithRuntime(ocr.app);
        const hit = pickBestOcrLine(ocr.lines, params.ocr_text);
        if (hit) {
          return {
            matched: true,
            elapsed_ms: Date.now() - start,
            ocr_match: hit,
          };
        }
      } else {
        // Avoid evicting the caller's 24-slot SnapshotStore on every unmatched poll iteration;
        // only persist the snapshot once the selector matches.
        this.assertAppAllowedWithRuntime(params.app);
        const raw = await this.driver.call<AxSnapshotResult>("ax_snapshot", {
          app: params.app,
          window_id: params.window_id,
        });
        this.assertAppAllowedWithRuntime(raw.app);
        const sanitized = this.safety.sanitizeSnapshot(raw);
        const tempSnap: StoredSnapshot = { ...sanitized, snapshot_id: "_probe", captured_at: Date.now(), modality: "ax" };
        const hit = this.snapshots.findSemantic(tempSnap, {
          app: params.app,
          window_id: params.window_id,
          label: params.label,
          role: params.role,
        });
        if (hit) {
          const saved = this.snapshots.save(sanitized, "ax");
          return {
            matched: true,
            elapsed_ms: Date.now() - start,
            snapshot_id: saved.snapshot_id,
            ref: hit.ref,
          };
        }
      }
      const remaining = timeoutMs - (Date.now() - start);
      if (remaining <= 0) break;
      await sleep(Math.min(pollMs, remaining));
    }

    throw new HandsError({
      code: "timeout",
      message: `wait_for timed out after ${timeoutMs}ms waiting for ${params.ocr_text ? `ocr="${params.ocr_text}"` : `label="${params.label ?? ""}" role="${params.role ?? ""}"`}.`,
      retryable: true,
    });
  }

  public async runBatch(params: {
    steps: BatchStep[];
    restore_focus?: boolean;
    restore_cursor?: boolean;
    show_hud?: boolean;
    hud_bounds?: Rect;
    reset_emergency_stop?: boolean;
    final_observe?: boolean;
    final_observe_mode?: ObserveMode;
    final_observe_delay_ms?: number;
  }): Promise<BatchResult> {
    const batchStart = Date.now();
    const reports: BatchStepReport[] = [];
    const showHud = params.show_hud ?? true;
    let savedFocus: FocusState | null = null;
    let latestSnapshotId: string | undefined;
    let activeApp: string | undefined = this.snapshots.get()?.app;
    let activeWindowId: number | undefined = this.snapshots.get()?.window_id;
    let activeHudBounds: Rect | undefined =
      params.hud_bounds ?? (await this.inferInitialHudBounds(params.steps));

    if (params.reset_emergency_stop) {
      await this.driver.call("reset_stop").catch(() => undefined);
      this.telemetry.setEmergencyStop(false, "Reset by hands_batch");
    }

    if (params.restore_focus || params.restore_cursor) {
      savedFocus = await this.driver
        .call<FocusState>("capture_focus_state")
        .catch(() => null);
    }

    try {
      for (let i = 0; i < params.steps.length; i++) {
        this.assertNotStopped();
        const step = params.steps[i]!;
        const stepStart = Date.now();

        if ("app" in step && step.app) {
          if (activeApp && !appNamesEquivalent(step.app, activeApp)) {
            activeWindowId = undefined;
          }
          activeApp = step.app;
        }
        if ("window_id" in step && step.window_id !== undefined) {
          activeWindowId = step.window_id;
        }
        this.telemetry.setActive(
          true,
          `Batch ${i + 1}/${params.steps.length}: ${this.describeStep(step)}`,
          activeApp
        );

        if (showHud) {
          const stepAllowsMouseYield = await this.stepRequiresForegroundPointer(
            step,
            activeApp,
            activeWindowId
          );
          await this.driver
            .call("hud_show", {
              bounds: activeHudBounds,
              status: `Step ${i + 1}/${params.steps.length}: ${this.describeStep(step)} · Esc to stop`,
              state: step.action === "wait" || step.action === "wait_for" ? "waiting" : "working",
              allow_mouse_yield: stepAllowsMouseYield,
            })
            .catch(() => undefined);
        }

        try {
          const data = await this.executeStep(step, latestSnapshotId, activeApp, activeWindowId);
          if (data && typeof data === "object") {
            const obj = data as {
              snapshot_id?: unknown;
              window_bounds?: Rect;
              bounds?: Rect;
              window_id?: number;
              app?: string;
            };
            if (typeof obj.snapshot_id === "string") {
              latestSnapshotId = obj.snapshot_id;
            }
            if (typeof obj.app === "string" && obj.app) activeApp = obj.app;
            if (typeof obj.window_id === "number" && obj.window_id > 0) {
              activeWindowId = obj.window_id;
            }
            const freshBounds = obj.window_bounds ?? obj.bounds;
            if (freshBounds && !params.hud_bounds) {
              activeHudBounds = freshBounds;
            }
          }
          reports.push({
            index: i,
            action: step.action,
            ok: true,
            duration_ms: Date.now() - stepStart,
            data,
          });
        } catch (err) {
          const handsErr =
            err instanceof HandsError
              ? err
              : new HandsError({
                  code: "internal_error",
                  message: err instanceof Error ? err.message : String(err),
                });
          reports.push({
            index: i,
            action: step.action,
            ok: false,
            duration_ms: Date.now() - stepStart,
            error: handsErr.toJSON(),
          });
          const totalDuration = Date.now() - batchStart;
          this.telemetry.audit.record({
            source: "batch",
            tool: "hands_batch",
            mode: "foreground",
            app: activeApp,
            window_id: activeWindowId,
            duration_ms: totalDuration,
            ok: false,
            error_code: String(handsErr.code),
            summary: `Failed at step ${i + 1}/${params.steps.length} (${step.action}): ${handsErr.message.slice(0, 140)}`,
          });
          return {
            ok: false,
            completed_steps: i,
            total_steps: params.steps.length,
            total_duration_ms: totalDuration,
            aborted_reason: `${handsErr.code}: ${handsErr.message}`,
            steps: reports,
            final_snapshot_id: latestSnapshotId,
          };
        }
      }

      let finalObserve: ObserveResult | undefined;
      if (params.final_observe) {
        const rawDelay = params.final_observe_delay_ms ?? 300;
        const delayMs = Number.isFinite(rawDelay) ? Math.max(0, Math.min(30_000, rawDelay)) : 300;
        if (delayMs > 0) await sleep(delayMs);
        finalObserve = await this.observe({
          app: activeApp,
          window_id: activeWindowId,
          mode: params.final_observe_mode ?? "auto",
        });
        latestSnapshotId = finalObserve.snapshot_id;
      }

      const totalDuration = Date.now() - batchStart;
      this.telemetry.audit.record({
        source: "batch",
        tool: "hands_batch",
        mode: "foreground",
        app: activeApp,
        window_id: activeWindowId,
        duration_ms: totalDuration,
        ok: true,
        summary: `Completed ${params.steps.length}/${params.steps.length} steps`,
      });

      return {
        ok: true,
        completed_steps: params.steps.length,
        total_steps: params.steps.length,
        total_duration_ms: totalDuration,
        steps: reports,
        final_snapshot_id: latestSnapshotId,
        final_observe: finalObserve,
      };
    } finally {
      this.telemetry.setActive(false);
      if (showHud) {
        await this.driver.call("hud_hide").catch(() => undefined);
      }
      if (savedFocus && (params.restore_focus || params.restore_cursor)) {
        await this.driver
          .call("restore_focus_state", {
            pid: params.restore_focus ? savedFocus.pid : undefined,
            app: params.restore_focus ? savedFocus.app : undefined,
            cursor: params.restore_cursor ? savedFocus.cursor : undefined,
          })
          .catch(() => undefined);
      }
    }
  }

  private async inferInitialHudBounds(steps: BatchStep[]): Promise<Rect | undefined> {
    const latest = this.snapshots.get();
    if (latest?.window_bounds) return latest.window_bounds;

    const firstApp = steps.find(
      (s): s is Extract<BatchStep, { app?: string }> =>
        "app" in s && typeof s.app === "string" && s.app.length > 0
    )?.app;
    if (!firstApp) return undefined;

    try {
      const list = await this.driver.call<ListWindowsResult>("list_windows", { app: firstApp });
      return list.windows[0]?.bounds;
    } catch {
      return undefined;
    }
  }

  private describeStep(step: BatchStep): string {
    switch (step.action) {
      case "focus_app":
        return `focus ${step.app ?? "window"}`;
      case "click":
      case "double_click":
      case "right_click":
        return `${step.action} ${step.ref ?? step.ocr_text ?? step.label ?? `(${step.x},${step.y})`}`;
      case "type_text":
        return `type ${typeof step.text === "string" ? step.text.length : 0} chars`;
      case "hotkey":
        return `hotkey ${Array.isArray(step.keys) ? step.keys.join("+") : ""}`;
      case "press_key":
      case "key":
        return `key ${step.keys ? step.keys.join("+") : (step.key ?? "")}`;
      case "wait_for":
        return `wait for ${step.ocr_text ?? step.label ?? step.role ?? "UI"}`;
      default:
        return step.action;
    }
  }

  private async stepRequiresForegroundPointer(
    step: BatchStep,
    activeApp?: string,
    activeWindowId?: number
  ): Promise<boolean> {
    if (
      step.action === "observe" ||
      step.action === "ax_snapshot" ||
      step.action === "ocr" ||
      step.action === "wait" ||
      step.action === "wait_for"
    ) {
      return false;
    }
    if (step.action === "focus_app") return true;
    const preferBg =
      "prefer_background" in step && step.prefer_background !== undefined
        ? step.prefer_background
        : true;
    if (!preferBg) return true;
    const hasTarget = Boolean(
      ("app" in step && step.app) ||
        ("window_id" in step && step.window_id !== undefined) ||
        ("ref" in step && step.ref) ||
        activeApp ||
        activeWindowId !== undefined
    );
    if (!hasTarget) return true;
    const targetApp = ("app" in step && step.app) ? step.app : activeApp;
    const targetWin = ("window_id" in step && step.window_id !== undefined) ? step.window_id : activeWindowId;
    const kind: "mouse" | "type" | "key" =
      step.action === "type_text"
        ? "type"
        : step.action === "key" || step.action === "press_key" || step.action === "hotkey"
          ? "key"
          : "mouse";
    return !(await this.canUseBackgroundPid(true, { app: targetApp, window_id: targetWin }, kind));
  }

  private async executeStep(
    step: BatchStep,
    fallbackSnapshotId?: string,
    fallbackApp?: string,
    fallbackWindowId?: number
  ): Promise<unknown> {
    switch (step.action) {
      case "focus_app":
        this.assertCanMutate("focus_app");
        this.assertAppAllowedWithRuntime(step.app);
        return this.driver.call<FocusAppResult>("focus_app", {
          app: step.app,
          pid: step.pid,
          window_id: step.window_id,
          launch: step.launch ?? true,
        });
      case "click":
        return this.clickTarget({
          ...step,
          app: step.app ?? (step.ref ? undefined : fallbackApp),
          window_id: step.window_id ?? (step.ref ? undefined : fallbackWindowId),
          snapshot_id: step.snapshot_id,
          button: step.button ?? "left",
          click_count: step.click_count ?? 1,
        });
      case "double_click":
        return this.clickTarget({
          ...step,
          app: step.app ?? (step.ref ? undefined : fallbackApp),
          window_id: step.window_id ?? (step.ref ? undefined : fallbackWindowId),
          snapshot_id: step.snapshot_id,
          button: "left",
          click_count: 2,
        });
      case "right_click":
        return this.clickTarget({
          ...step,
          app: step.app ?? (step.ref ? undefined : fallbackApp),
          window_id: step.window_id ?? (step.ref ? undefined : fallbackWindowId),
          snapshot_id: step.snapshot_id,
          button: "right",
          click_count: 1,
        });
      case "type_text":
        return this.typeText({
          ...step,
          app: step.app ?? (step.ref ? undefined : fallbackApp),
          window_id: step.window_id ?? (step.ref ? undefined : fallbackWindowId),
          snapshot_id: step.snapshot_id,
        });
      case "press_key":
      case "key":
        return this.pressKeyOrChord({
          app: step.app ?? fallbackApp,
          pid: step.pid,
          window_id: step.window_id ?? fallbackWindowId,
          key: step.key,
          keys: step.keys,
          modifiers: step.modifiers,
          repeat: step.repeat,
          delay_ms: step.delay_ms,
          prefer_background: step.prefer_background,
        });
      case "hotkey":
        return this.pressKeyOrChord({
          app: step.app ?? fallbackApp,
          pid: step.pid,
          window_id: step.window_id ?? fallbackWindowId,
          keys: step.keys,
          repeat: step.repeat ?? 1,
          delay_ms: step.delay_ms ?? 40,
          prefer_background: step.prefer_background,
        });
      case "scroll":
        return this.scrollTarget({
          app: step.app ?? fallbackApp,
          pid: step.pid,
          window_id: step.window_id ?? fallbackWindowId,
          x: step.x,
          y: step.y,
          delta_x: step.delta_x ?? 0,
          delta_y: step.delta_y ?? -120,
          repeat: step.repeat ?? 1,
          delay_ms: step.delay_ms ?? 35,
          prefer_background: step.prefer_background,
        });
      case "drag":
        return this.dragTarget({
          app: step.app ?? fallbackApp,
          pid: step.pid,
          window_id: step.window_id ?? fallbackWindowId,
          x1: step.x1,
          y1: step.y1,
          x2: step.x2,
          y2: step.y2,
          duration_ms: step.duration_ms ?? 250,
          prefer_background: step.prefer_background,
        });
      case "wait": {
        const clampedMs = Number.isFinite(step.ms) ? Math.min(30_000, Math.max(0, step.ms)) : 0;
        await sleep(clampedMs);
        return { waited_ms: clampedMs };
      }
      case "wait_for":
        return this.waitFor({
          ...step,
          app: step.app ?? fallbackApp,
          window_id: step.window_id ?? (!step.app ? fallbackWindowId : undefined),
        });
      case "observe":
        return this.observe({
          ...step,
          app: step.app ?? fallbackApp,
          window_id: step.window_id ?? (!step.app ? fallbackWindowId : undefined),
        });
      case "ax_snapshot": {
        const snap = await this.takeSnapshot({
          ...step,
          app: step.app ?? fallbackApp,
          window_id: step.window_id ?? (!step.app ? fallbackWindowId : undefined),
        });
        return {
          snapshot_id: snap.snapshot_id,
          window_bounds: snap.window_bounds,
          node_count: snap.nodes.length,
          compact: SnapshotStore.formatCompact(snap),
        };
      }
      case "ocr": {
        const targetApp = step.app ?? fallbackApp;
        this.assertAppAllowedWithRuntime(targetApp);
        const ocr = await this.driver.call<OcrResult>("ocr", {
          app: targetApp,
          window_id: step.window_id ?? (!step.app ? fallbackWindowId : undefined),
          languages: step.languages,
        });
        if (ocr.app) this.assertAppAllowedWithRuntime(ocr.app);
        return ocr;
      }
      default:
        throw new HandsError({
          code: "internal_error",
          message: `Unknown batch step action: "${String((step as { action?: unknown }).action ?? "")}".`,
          retryable: false,
        });
    }
  }
}
