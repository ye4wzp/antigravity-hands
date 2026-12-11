import fs from "node:fs";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioDriverClient } from "../driver/client.js";
import type { AuditSummary } from "../diagnostics/audit.js";
import { getPackageVersion } from "../driver/locator.js";
import { signalLiveDrivers } from "../hooks/runner.js";
import {
  HandsError,
  type DriverHealth,
  type FocusAppResult,
  type IDriverClient,
  type ListWindowsResult,
  type ScreenshotResult,
} from "../types.js";
import { TelemetryStore, type TelemetryState } from "./telemetry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIND_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1024 * 1024;

const FALLBACK_PRELOAD_JS = `/* Standalone Antigravity Hands sidecar preload stub */
(function () {
  window.addEventListener("message", function (event) {
    if (event.data && event.data.type === "theme-change" && event.data.payload && event.data.payload.cssVariables) {
      var vars = event.data.payload.cssVariables;
      for (var k in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, k)) {
          document.documentElement.style.setProperty(k, vars[k]);
        }
      }
    }
  });
  var params = new URLSearchParams(window.location.search);
  window.sidecar = window.sidecar || {
    token: params.get("token"),
    conversationId: params.get("conversationId"),
  };
})();
`;

function loadHostPreloadJs(): string {
  const candidates: string[] = [];
  const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (appDataDir) {
    candidates.push(path.join(appDataDir, "lib", "node_modules", "sidecar_sdk", "preload.js"));
  }
  candidates.push(
    path.join(os.homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "preload.js"),
    path.join(os.homedir(), ".gemini", "antigravity-cli", "lib", "node_modules", "sidecar_sdk", "preload.js")
  );
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const content = fs.readFileSync(candidate, "utf8");
        if (content.trim()) return content;
      }
    } catch {
      // fall through
    }
  }
  return FALLBACK_PRELOAD_JS;
}

function loadUiHtml(): string {
  const candidates = [
    path.join(__dirname, "ui.html"),
    path.resolve(__dirname, "..", "..", "src", "sidecar", "ui.html"),
    path.resolve(__dirname, "..", "..", "dist", "sidecar", "ui.html"),
    path.resolve(__dirname, "..", "..", "..", "src", "sidecar", "ui.html"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate, "utf8");
      }
    } catch {
      // continue
    }
  }
  return "<!doctype html><html><body><h1>Antigravity Hands Console UI missing</h1></body></html>";
}

function injectTokenIntoHtml(html: string, token: string, conversationId: string): string {
  if (!token) return html;
  const suffix =
    `token=${encodeURIComponent(token)}` +
    (conversationId ? `&conversationId=${encodeURIComponent(conversationId)}` : "");
  return html.replace(/\b(href|src)=(["'])(\/[^"'\s>]*)\2/g, (match, attr, quote, urlPath) => {
    if (String(urlPath).startsWith("//")) return match;
    const [base, hash] = String(urlPath).split("#");
    const sep = base!.includes("?") ? "&" : "?";
    return `${attr}=${quote}${base}${sep}${suffix}${hash ? `#${hash}` : ""}${quote}`;
  });
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolve(typeof parsed === "object" && parsed !== null ? parsed : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

export interface LiveStreamStatus {
  enabled: boolean;
  streaming: boolean;
  interval_ms: number;
  target_app: string | null;
  target_window_id: number | null;
  pinned: boolean;
  frames_streamed: number;
  last_capture_ms: number | null;
  last_error: string | null;
}

export interface HandsSidecarOptions {
  port?: number;
  token?: string;
  telemetry?: TelemetryStore;
  driverFactory?: () => IDriverClient;
  writeServerInfo?: boolean;
  liveStream?: boolean;
  liveActiveIntervalMs?: number;
  liveIdleIntervalMs?: number;
  liveDeepIdleIntervalMs?: number;
  liveMaxWidth?: number;
}

export class HandsSidecarServer {
  private readonly portRequested: number;
  private readonly token: string | undefined;
  private readonly telemetry: TelemetryStore;
  private readonly driverFactory: () => IDriverClient;
  private readonly writeServerInfo: boolean;
  private readonly sseClients = new Set<ServerResponse>();
  private readonly preloadJs: string;
  private readonly uiHtml: string;
  private readonly liveActiveIntervalMs: number;
  private readonly liveIdleIntervalMs: number;
  private readonly liveDeepIdleIntervalMs: number;
  private readonly liveMaxWidth: number;

  private server: Server | null = null;
  private boundPort = 0;
  private driver: IDriverClient | null = null;
  private watcher: fs.FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private liveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBroadcastKey = "";
  private serverInfoPath: string | null = null;

  private stopped = false;
  private liveStreamEnabled: boolean;
  private liveCaptureInFlight = false;
  private livePinnedApp: string | null = null;
  private livePinnedWindowId: number | null = null;
  private liveFramesStreamed = 0;
  private liveLastCaptureMs: number | null = null;
  private liveLastError: string | null = null;
  private lastLiveBuffer: Buffer | null = null;
  private lastLiveTargetKey = "";
  private liveUnchangedStreak = 0;
  private lastViewerInteractionAt = 0;
  private lastActionEventId = "";
  private lastActionAt = 0;
  private cachedDiagnostics: AuditSummary | null = null;
  private cachedDiagnosticsAt = 0;

  constructor(options?: HandsSidecarOptions) {
    const envPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
      ? Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT, 10)
      : NaN;
    this.portRequested =
      options?.port ?? (Number.isFinite(envPort) ? envPort : 48120);
    this.token =
      options?.token ??
      process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ??
      process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ??
      process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN;
    this.telemetry = options?.telemetry ?? new TelemetryStore();
    this.driverFactory =
      options?.driverFactory ?? (() => new StdioDriverClient({ instanceTag: "sidecar" }));
    this.writeServerInfo = options?.writeServerInfo ?? !process.env.NODE_TEST_CONTEXT;
    this.liveStreamEnabled = options?.liveStream ?? !process.env.NODE_TEST_CONTEXT;
    this.liveActiveIntervalMs = Math.max(50, options?.liveActiveIntervalMs ?? 750);
    this.liveIdleIntervalMs = Math.max(80, options?.liveIdleIntervalMs ?? 2200);
    this.liveDeepIdleIntervalMs = Math.max(this.liveIdleIntervalMs, options?.liveDeepIdleIntervalMs ?? 5000);
    this.liveMaxWidth = Math.max(320, options?.liveMaxWidth ?? 960);
    this.preloadJs = loadHostPreloadJs();
    this.uiHtml = loadUiHtml();
  }

  public getPort(): number {
    return this.boundPort;
  }

  public async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.server) {
      return {
        host: BIND_HOST,
        port: this.boundPort,
        url: `http://${BIND_HOST}:${this.boundPort}`,
      };
    }

    this.stopped = false;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          this.sendJson(
            res,
            { error: err instanceof Error ? err.message : String(err) },
            500
          );
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.portRequested, BIND_HOST, () => {
        server.off("error", reject);
        const addr = server.address();
        this.boundPort =
          addr && typeof addr === "object" ? addr.port : this.portRequested;
        this.server = server;
        resolve();
      });
    });

    this.startWatchingTelemetry();

    if (this.writeServerInfo) {
      try {
        const infoDir = path.join(os.homedir(), ".gemini", "antigravity-hands");
        fs.mkdirSync(infoDir, { recursive: true });
        this.serverInfoPath = path.join(infoDir, "sidecar_info.json");
        fs.writeFileSync(
          this.serverInfoPath,
          JSON.stringify(
            {
              name: "hands_console",
              host: BIND_HOST,
              port: this.boundPort,
              url: `http://${BIND_HOST}:${this.boundPort}`,
              pid: process.pid,
              started_at: new Date().toISOString(),
            },
            null,
            2
          ),
          { mode: 0o600 }
        );
      } catch {
        // non-fatal
      }
    }

    return {
      host: BIND_HOST,
      port: this.boundPort,
      url: `http://${BIND_HOST}:${this.boundPort}`,
    };
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.clearLiveTimer();
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    if (this.driver) {
      const drv = this.driver;
      this.driver = null;
      await drv.close().catch(() => undefined);
    }

    if (this.serverInfoPath) {
      try {
        fs.rmSync(this.serverInfoPath, { force: true });
      } catch {
        // ignore
      }
      this.serverInfoPath = null;
    }

    if (this.server) {
      const srv = this.server;
      this.server = null;
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private getDriver(): IDriverClient {
    if (!this.driver) {
      const drv = this.driverFactory();
      if (drv instanceof StdioDriverClient) {
        drv.setUnexpectedExitHandler((info) => {
          this.telemetry.audit.record({
            source: "sidecar",
            tool: "sidecar_driver",
            mode: "system",
            ok: false,
            severity: "error",
            error_code: "driver_unavailable",
            anomalies: ["driver_exit"],
            summary: `Sidecar driver (${info.instanceTag}) exited unexpectedly (code=${info.code}, signal=${info.signal})`,
          });
          this.cachedDiagnosticsAt = 0;
        });
      }
      this.driver = drv;
    }
    return this.driver;
  }

  private getDiagnosticsCached(forceRefresh = false, hours = 24): AuditSummary {
    const now = Date.now();
    if (
      !forceRefresh &&
      hours === 24 &&
      this.cachedDiagnostics &&
      now - this.cachedDiagnosticsAt < 3000
    ) {
      return this.cachedDiagnostics;
    }
    const summary = this.telemetry.audit.summarize({ hours, maxRecentIssues: 15 });
    if (hours === 24) {
      this.cachedDiagnostics = summary;
      this.cachedDiagnosticsAt = now;
    }
    return summary;
  }

  private validateToken(req: IncomingMessage, url: URL): boolean {
    if (!this.token) return true;
    const headerVal = req.headers["x-sidecar-token"];
    const provided =
      (typeof headerVal === "string" ? headerVal.trim() : "") ||
      url.searchParams.get("token")?.trim() ||
      "";
    return provided === this.token;
  }

  private sendJson(res: ServerResponse, payload: unknown, status = 200): void {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(payload));
  }

  private getLiveStreamStatus(state: TelemetryState): LiveStreamStatus {
    const pinned = this.livePinnedApp !== null;
    const targetApp = pinned ? this.livePinnedApp : state.current_app;
    const targetWindowId = pinned ? this.livePinnedWindowId : state.current_window_id;
    const isPermError = Boolean(
      this.liveLastError && /permission|screen.?recording|denied|not granted/i.test(this.liveLastError)
    );
    const now = Date.now();
    const lastActivity = Math.max(this.lastActionAt, this.lastViewerInteractionAt);
    const recentlyActive = state.active || (lastActivity > 0 && now - lastActivity < 10_000);
    const deepIdle =
      !recentlyActive &&
      this.liveUnchangedStreak >= 5 &&
      (lastActivity === 0 || now - lastActivity >= 90_000);
    const intervalMs = isPermError
      ? 10_000
      : recentlyActive
        ? this.liveActiveIntervalMs
        : deepIdle
          ? this.liveDeepIdleIntervalMs
          : this.liveIdleIntervalMs;
    return {
      enabled: this.liveStreamEnabled,
      streaming: !this.stopped && this.liveStreamEnabled && this.sseClients.size > 0,
      interval_ms: intervalMs,
      target_app: targetApp ?? null,
      target_window_id: targetWindowId ?? null,
      pinned,
      frames_streamed: this.liveFramesStreamed,
      last_capture_ms: this.liveLastCaptureMs,
      last_error: this.liveLastError,
    };
  }

  private formatStatePayload(state: TelemetryState) {
    const diag = this.getDiagnosticsCached(false, 24);
    return {
      server_version: getPackageVersion(),
      state,
      live_stream: this.getLiveStreamStatus(state),
      diagnostics: {
        window_hours: diag.window_hours,
        total_ops: diag.total_ops,
        error_ops: diag.error_ops,
        warn_ops: diag.warn_ops,
        success_rate: diag.success_rate,
        latency_ms: diag.latency_ms,
        anomaly_counts: diag.anomaly_counts,
        error_counts: diag.error_counts,
        recent_issues: diag.recent_issues.slice(0, 10),
      },
    };
  }

  private makeBroadcastKey(state: TelemetryState): string {
    const diag = this.getDiagnosticsCached(false, 24);
    return [
      state.version,
      state.updated_at,
      state.latest_frame?.id ?? "",
      this.liveStreamEnabled ? "1" : "0",
      this.sseClients.size > 0 ? "1" : "0",
      this.livePinnedApp ?? "",
      this.livePinnedWindowId ?? "",
      this.liveFramesStreamed,
      this.liveLastError ?? "",
      diag.error_ops,
      diag.warn_ops,
      diag.recent_issues[0]?.ts ?? "",
    ].join(":");
  }

  private clearLiveTimer(): void {
    if (this.liveTimer) {
      clearTimeout(this.liveTimer);
      this.liveTimer = null;
    }
  }

  private scheduleLiveTick(delayMs: number): void {
    this.clearLiveTimer();
    if (this.stopped || !this.liveStreamEnabled || this.sseClients.size === 0) {
      return;
    }
    this.liveTimer = setTimeout(() => {
      this.liveTimer = null;
      void this.captureLiveFrameOnce();
    }, Math.max(40, delayMs));
    this.liveTimer.unref?.();
  }

  private async captureLiveFrameOnce(): Promise<void> {
    if (this.stopped || !this.liveStreamEnabled || this.sseClients.size === 0) {
      return;
    }
    if (this.liveCaptureInFlight) {
      return;
    }
    this.liveCaptureInFlight = true;
    const started = Date.now();
    try {
      const state = this.telemetry.readState();

      // Keep explicit Set-of-Marks overlays visible briefly unless a newer desktop action landed.
      if (state.latest_frame?.annotated && !state.latest_frame.is_live) {
        const frameTs = Date.parse(state.latest_frame.ts);
        const ageMs = Number.isFinite(frameTs) ? Date.now() - frameTs : Infinity;
        if (ageMs >= 0 && ageMs < 6000 && this.lastActionAt <= frameTs) {
          return;
        }
      }

      const pinned = this.livePinnedApp !== null;
      const targetApp = (pinned ? this.livePinnedApp : state.current_app) ?? undefined;
      const targetWindowId = (pinned ? this.livePinnedWindowId : state.current_window_id) ?? undefined;

      const grab = async (app?: string, windowId?: number): Promise<ScreenshotResult> =>
        this.getDriver().call<ScreenshotResult>("screenshot", {
          app,
          window_id: windowId,
          annotate: false,
          format: "jpeg",
          max_width: this.liveMaxWidth,
        });

      const isStaleWindowErr = (err: unknown): boolean => {
        if (
          err instanceof HandsError &&
          (err.code === "window_not_found" || err.code === "window_not_visible")
        ) {
          return true;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return /window_not_found|window_not_visible|no window found|not found|blank\/black|not visible|no matching/i.test(
          msg
        );
      };

      let shot: ScreenshotResult;
      try {
        shot = await grab(targetApp, targetWindowId);
      } catch (firstErr) {
        const isStaleWin = isStaleWindowErr(firstErr);
        if (targetWindowId !== undefined && isStaleWin) {
          if (pinned) this.livePinnedWindowId = null;
          try {
            shot = await grab(targetApp, undefined);
          } catch (secondErr) {
            if (targetApp && !pinned && isStaleWindowErr(secondErr)) {
              shot = await grab(undefined, undefined);
            } else {
              throw secondErr;
            }
          }
        } else if (targetApp && !pinned && isStaleWin) {
          shot = await grab(undefined, undefined);
        } else {
          throw firstErr;
        }
      }

      if (this.stopped) return;

      const hadError = this.liveLastError !== null;
      this.liveLastError = null;
      this.liveLastCaptureMs = Date.now() - started;

      const latencyThresholdMs = this.liveFramesStreamed === 0 ? 2500 : 1200;
      if (
        shot.capture_backend === "screencapture" ||
        shot.sck_timed_out === true ||
        this.liveLastCaptureMs > latencyThresholdMs
      ) {
        this.telemetry.audit.record(
          {
            source: "sidecar",
            tool: "live_stream_capture",
            mode: "observe",
            app: shot.app ?? targetApp ?? "Desktop",
            window_id: shot.window_id ?? targetWindowId ?? null,
            duration_ms: this.liveLastCaptureMs,
            ok: true,
            severity: "warn",
            anomalies: ["capture_degraded"],
            summary: `Live preview degraded (${this.liveLastCaptureMs}ms, backend=${shot.capture_backend ?? "unknown"}${shot.sck_timed_out ? ", sck_timeout" : ""})`,
          },
          { throttleKey: "sidecar:live_capture_degraded", throttleMs: 60_000 }
        );
        this.cachedDiagnosticsAt = 0;
      }

      const buf = Buffer.from(shot.data_base64, "base64");
      const resolvedApp = shot.app ?? targetApp ?? "Desktop";
      const targetKey = `${resolvedApp}:${shot.window_id ?? ""}`;
      const isDuplicate =
        this.lastLiveBuffer !== null &&
        this.lastLiveBuffer.length === buf.length &&
        this.lastLiveBuffer.equals(buf) &&
        this.lastLiveTargetKey === targetKey &&
        Boolean(state.latest_frame) &&
        !state.latest_frame?.annotated;

      if (isDuplicate) {
        this.liveUnchangedStreak += 1;
        if (hadError || this.liveUnchangedStreak === 5) {
          this.broadcastNow(this.telemetry.readState());
        }
        return;
      }

      this.liveUnchangedStreak = 0;
      this.lastLiveBuffer = buf;
      this.lastLiveTargetKey = targetKey;
      this.liveFramesStreamed += 1;

      this.telemetry.recordFrame(
        {
          app: resolvedApp,
          window_title: resolvedApp,
          mime_type: shot.mime_type,
          width: shot.width,
          height: shot.height,
          logical_bounds: shot.logical_bounds,
          annotated: false,
          marks_count: 0,
          is_live: true,
        },
        shot.data_base64,
        { saveToHistory: false, updateCurrentApp: false }
      );
      this.broadcastNow(this.telemetry.readState());
    } catch (err) {
      if (this.stopped) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.telemetry.audit.record(
        {
          source: "sidecar",
          tool: "live_stream_capture",
          mode: "observe",
          ok: false,
          severity: "error",
          error_code: "capture_error",
          summary: `Live stream error: ${msg.slice(0, 160)}`,
        },
        { throttleKey: `sidecar:live_err:${msg.slice(0, 60)}`, throttleMs: 60_000 }
      );
      this.cachedDiagnosticsAt = 0;
      if (msg !== this.liveLastError) {
        this.liveLastError = msg;
        this.broadcastNow(this.telemetry.readState());
      }
    } finally {
      this.liveCaptureInFlight = false;
      if (!this.stopped && this.liveStreamEnabled && this.sseClients.size > 0) {
        const nextDelay = this.getLiveStreamStatus(this.telemetry.readState()).interval_ms;
        this.scheduleLiveTick(nextDelay);
      }
    }
  }

  private startWatchingTelemetry(): void {
    const initialState = this.telemetry.readState();
    const initialAction = [...initialState.events]
      .reverse()
      .find((ev) => ev.tool !== "console_capture" && ev.tool !== "console_capture_som");
    if (initialAction) {
      this.lastActionEventId = initialAction.id;
    }

    const checkAndBroadcast = () => {
      if (this.sseClients.size === 0) return;
      const state = this.telemetry.readState();

      const latestAction = [...state.events]
        .reverse()
        .find((ev) => ev.tool !== "console_capture" && ev.tool !== "console_capture_som");
      if (latestAction && latestAction.id !== this.lastActionEventId) {
        this.lastActionEventId = latestAction.id;
        this.lastActionAt = Date.now();
        this.liveUnchangedStreak = 0;
        if (this.liveStreamEnabled && !this.liveCaptureInFlight) {
          this.scheduleLiveTick(180);
        }
      }

      const key = this.makeBroadcastKey(state);
      if (key === this.lastBroadcastKey) return;
      this.lastBroadcastKey = key;
      const msg = `data: ${JSON.stringify(this.formatStatePayload(state))}\n\n`;
      for (const client of this.sseClients) {
        if (client.writableEnded || client.destroyed) {
          this.sseClients.delete(client);
          continue;
        }
        try {
          client.write(msg);
        } catch {
          this.sseClients.delete(client);
        }
      }
      if (this.sseClients.size === 0) {
        this.clearLiveTimer();
      }
    };

    try {
      fs.mkdirSync(this.telemetry.dir, { recursive: true });
      this.watcher = fs.watch(this.telemetry.dir, () => checkAndBroadcast());
      this.watcher.unref?.();
      this.watcher.on("error", () => {
        // Polling fallback remains active
      });
    } catch {
      // Polling fallback remains active
    }

    this.pollTimer = setInterval(checkAndBroadcast, 350);
    this.pollTimer.unref?.();

    this.pingTimer = setInterval(() => {
      for (const client of this.sseClients) {
        if (client.writableEnded || client.destroyed) {
          this.sseClients.delete(client);
          continue;
        }
        try {
          client.write(": ping\n\n");
        } catch {
          this.sseClients.delete(client);
        }
      }
      if (this.sseClients.size === 0) {
        this.clearLiveTimer();
      }
    }, 15_000);
    this.pingTimer.unref?.();
  }

  private broadcastNow(state: TelemetryState): void {
    this.lastBroadcastKey = this.makeBroadcastKey(state);
    if (this.sseClients.size === 0) return;
    const msg = `data: ${JSON.stringify(this.formatStatePayload(state))}\n\n`;
    for (const client of this.sseClients) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.write(msg);
      } catch {
        this.sseClients.delete(client);
      }
    }
    if (this.sseClients.size === 0) {
      this.clearLiveTimer();
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token");

    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://${BIND_HOST}:${this.boundPort || this.portRequested}`);
    const pathname = url.pathname || "/";

    // Static pages (GET)
    if (method === "GET" && (pathname === "/" || pathname === "/ui.html")) {
      const headerToken =
        typeof req.headers["x-sidecar-token"] === "string"
          ? req.headers["x-sidecar-token"].trim()
          : "";
      const token = url.searchParams.get("token")?.trim() || headerToken;
      const convId = url.searchParams.get("conversationId")?.trim() || "";
      const html = token ? injectTokenIntoHtml(this.uiHtml, token, convId) : this.uiHtml;
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }

    if (method === "GET" && pathname === "/preload.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(this.preloadJs);
      return;
    }

    // Mutating requests require sidecar auth token when configured
    if (method !== "GET" && !this.validateToken(req, url)) {
      this.sendJson(res, { error: "unauthorized" }, 401);
      return;
    }

    if (method === "GET" && pathname === "/api/state") {
      this.sendJson(res, this.formatStatePayload(this.telemetry.readState()));
      return;
    }

    if (method === "GET" && pathname === "/api/diagnostics") {
      const hoursParam = Number.parseFloat(url.searchParams.get("hours") ?? "24");
      const hours = Number.isFinite(hoursParam) && hoursParam > 0 ? Math.round(hoursParam) : 24;
      const summary = this.getDiagnosticsCached(true, hours);
      this.sendJson(res, { ok: true, diagnostics: summary });
      return;
    }

    if (method === "GET" && pathname === "/api/events") {
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      this.sseClients.add(res);
      this.lastViewerInteractionAt = Date.now();
      this.liveUnchangedStreak = 0;
      const state = this.telemetry.readState();
      res.write(`data: ${JSON.stringify(this.formatStatePayload(state))}\n\n`);
      if (this.liveStreamEnabled && !this.liveCaptureInFlight && !this.liveTimer) {
        this.scheduleLiveTick(100);
      }
      const cleanup = () => {
        this.sseClients.delete(res);
        if (this.sseClients.size === 0) {
          this.clearLiveTimer();
        }
      };
      req.once("close", cleanup);
      res.once("close", cleanup);
      res.once("error", cleanup);
      return;
    }

    if (method === "POST" && pathname === "/api/live") {
      const body = await readJsonBody(req);
      if (body.auto_follow === true) {
        this.livePinnedApp = null;
        this.livePinnedWindowId = null;
        this.lastLiveBuffer = null;
      } else if (typeof body.app === "string" && body.app.trim()) {
        this.livePinnedApp = body.app.trim();
        this.livePinnedWindowId = typeof body.window_id === "number" ? body.window_id : null;
        this.lastLiveBuffer = null;
        if (body.enabled !== false) {
          this.liveStreamEnabled = true;
        }
      }
      if (typeof body.enabled === "boolean") {
        this.liveStreamEnabled = body.enabled;
      }
      this.lastViewerInteractionAt = Date.now();
      this.liveUnchangedStreak = 0;
      this.liveLastError = null;
      if (!this.liveStreamEnabled) {
        this.clearLiveTimer();
      } else if (this.sseClients.size > 0) {
        this.lastLiveBuffer = null;
        this.scheduleLiveTick(60);
      }
      const state = this.telemetry.readState();
      this.broadcastNow(state);
      this.sendJson(res, {
        ok: true,
        live_stream: this.getLiveStreamStatus(state),
        state,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/frame") {
      const frameId = url.searchParams.get("id") || undefined;
      const frame = this.telemetry.readFrame(frameId);
      if (!frame) {
        this.sendJson(res, { error: "No frame captured yet" }, 404);
        return;
      }
      res.writeHead(200, {
        "Content-Type": frame.mimeType,
        "Cache-Control": "no-store",
        "Content-Length": frame.buffer.length,
      });
      res.end(frame.buffer);
      return;
    }

    if (method === "POST" && pathname === "/api/policy") {
      const body = await readJsonBody(req);
      const state = this.telemetry.updateRuntimePolicy({
        read_only: typeof body.read_only === "boolean" ? body.read_only : undefined,
        add_allowed_app:
          typeof body.add_allowed_app === "string" ? body.add_allowed_app : undefined,
        remove_allowed_app:
          typeof body.remove_allowed_app === "string" ? body.remove_allowed_app : undefined,
      });
      this.broadcastNow(state);
      this.sendJson(res, { ok: true, state });
      return;
    }

    if (method === "GET" && pathname === "/api/health") {
      try {
        const health = await this.getDriver().call<DriverHealth>("health");
        this.telemetry.updateDriverInfo(health, "sidecar");
        this.cachedDiagnosticsAt = 0;
        const state = this.telemetry.readState();
        this.broadcastNow(state);
        this.sendJson(res, { ok: true, health, state });
      } catch (err) {
        this.sendJson(
          res,
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          503
        );
      }
      return;
    }

    if (method === "GET" && pathname === "/api/windows") {
      try {
        const appFilter = url.searchParams.get("app") || undefined;
        const result = await this.getDriver().call<ListWindowsResult>("list_windows", {
          app: appFilter,
          include_minimized: true,
        });
        this.sendJson(res, { ok: true, ...result });
      } catch (err) {
        this.sendJson(
          res,
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          503
        );
      }
      return;
    }

    if (method === "POST" && pathname === "/api/stop") {
      const signaled = signalLiveDrivers();
      if (this.driver) {
        await this.driver.call("release_keys").catch(() => undefined);
      }
      const state = this.telemetry.setEmergencyStop(
        true,
        `Emergency stop triggered from Live Console (${signaled} driver signaled)`
      );
      this.broadcastNow(state);
      this.sendJson(res, { ok: true, signaled, state });
      return;
    }

    if (method === "POST" && pathname === "/api/reset") {
      try {
        await this.getDriver().call("reset_stop").catch(() => undefined);
      } catch {
        // ignore if driver not available
      }
      const state = this.telemetry.setEmergencyStop(false, "Resumed from Live Console");
      this.broadcastNow(state);
      this.sendJson(res, { ok: true, state });
      return;
    }

    if (method === "POST" && pathname === "/api/capture") {
      const body = await readJsonBody(req);
      const start = Date.now();
      const annotate = Boolean(body.annotate);
      const app = typeof body.app === "string" && body.app.trim() ? body.app.trim() : undefined;
      const windowId =
        typeof body.window_id === "number" ? body.window_id : undefined;

      try {
        const shot = await this.getDriver().call<ScreenshotResult>("screenshot", {
          app,
          window_id: windowId,
          annotate,
          format: "jpeg",
          max_width: 1280,
          languages: ["zh-Hans", "zh-Hant", "en-US"],
        });

        const frame = this.telemetry.recordFrame(
          {
            app: shot.app ?? app ?? "Desktop",
            window_title: shot.app ?? app ?? "Desktop",
            mime_type: shot.mime_type,
            width: shot.width,
            height: shot.height,
            logical_bounds: shot.logical_bounds,
            annotated: annotate,
            marks_count: shot.marks?.length ?? 0,
          },
          shot.data_base64
        );
        this.lastLiveBuffer = null;

        const captureMs = Date.now() - start;
        const degraded =
          shot.capture_backend === "screencapture" ||
          shot.sck_timed_out === true ||
          (!annotate && captureMs > 1200);
        const state = this.telemetry.recordEvent({
          source: "sidecar",
          tool: annotate ? "console_capture_som" : "console_capture",
          mode: "observe",
          app: shot.app ?? app ?? "Desktop",
          summary: `${shot.width}x${shot.height}${annotate ? ` · SoM ${shot.marks?.length ?? 0} marks` : ""}${shot.capture_backend === "screencapture" ? " [cli-fallback]" : ""}`,
          duration_ms: captureMs,
          ok: true,
          anomalies: degraded ? ["capture_degraded"] : undefined,
        });
        this.cachedDiagnosticsAt = 0;
        this.broadcastNow(state);
        this.sendJson(res, { ok: true, frame, state });
      } catch (err) {
        this.sendJson(
          res,
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500
        );
      }
      return;
    }

    if (method === "POST" && pathname === "/api/focus") {
      const body = await readJsonBody(req);
      const start = Date.now();
      try {
        const result = await this.getDriver().call<FocusAppResult>("focus_app", {
          app: typeof body.app === "string" ? body.app : undefined,
          window_id: typeof body.window_id === "number" ? body.window_id : undefined,
          pid: typeof body.pid === "number" ? body.pid : undefined,
          launch: true,
        });
        const state = this.telemetry.recordEvent({
          tool: "console_focus",
          mode: "foreground",
          app: result.app ?? (typeof body.app === "string" ? body.app : undefined),
          window_id: result.window_id,
          summary: `Focused ${result.app ?? "window"}${result.unminimized ? " (un-minimized)" : ""}`,
          duration_ms: Date.now() - start,
          ok: true,
        });
        this.broadcastNow(state);
        this.sendJson(res, { ok: true, result, state });
      } catch (err) {
        this.sendJson(
          res,
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          500
        );
      }
      return;
    }

    if (method === "POST" && pathname === "/api/clear") {
      const state = this.telemetry.clearHistory();
      this.broadcastNow(state);
      this.sendJson(res, { ok: true, state });
      return;
    }

    this.sendJson(res, { error: "Not found" }, 404);
  }
}

export async function runSidecarCli(options?: { port?: number }): Promise<void> {
  const sidecar = new HandsSidecarServer({ port: options?.port });
  const info = await sidecar.start();
  console.log(`[antigravity-hands sidecar] listening on ${info.url}`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await sidecar.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGHUP", () => void shutdown());
}
