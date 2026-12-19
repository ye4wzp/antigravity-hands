import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioDriverClient } from "../driver/client.js";
import type { AuditSummary } from "../diagnostics/audit.js";
import { getPackageVersion } from "../driver/locator.js";
import { signalLiveDrivers } from "../hooks/runner.js";
import { SafetyPolicyEngine, loadSafetyConfig } from "../safety/policy.js";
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
    if (event.source !== window.parent && event.origin !== window.location.origin) {
      return;
    }
    if (event.data && event.data.type === "theme-change" && event.data.payload && event.data.payload.cssVariables) {
      var vars = event.data.payload.cssVariables;
      for (var k in vars) {
        if (
          Object.prototype.hasOwnProperty.call(vars, k) &&
          /^--[a-zA-Z0-9_-]+$/.test(k) &&
          typeof vars[k] === "string"
        ) {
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
  safety?: SafetyPolicyEngine;
  driverFactory?: () => IDriverClient;
  writeServerInfo?: boolean;
  liveStream?: boolean;
  liveActiveIntervalMs?: number;
  liveIdleIntervalMs?: number;
  liveDeepIdleIntervalMs?: number;
  liveMaxWidth?: number;
  watchParentPid?: boolean;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export class HandsSidecarServer {
  private readonly portRequested: number;
  private readonly token: string;
  private readonly tokenAutoGenerated: boolean;
  private readonly telemetry: TelemetryStore;
  private readonly safety: SafetyPolicyEngine;
  private readonly driverFactory: () => IDriverClient;
  private readonly writeServerInfo: boolean;
  private readonly watchParentPid: boolean;
  private readonly initialPpid: number;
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
  private watchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private parentWatchTimer: ReturnType<typeof setInterval> | null = null;
  private liveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBroadcastKey = "";
  private serverInfoPath: string | null = null;

  private stopped = false;
  private liveStreamEnabled: boolean;
  private liveCaptureInFlight = false;
  private liveConfigGen = 0;
  private livePinnedApp: string | null = null;
  private livePinnedWindowId: number | null = null;
  private staleTargetKey: string | null = null;
  private staleWindowOnly = false;
  private liveFramesStreamed = 0;
  private liveLastCaptureMs: number | null = null;
  private liveLastError: string | null = null;
  private liveConsecutiveErrors = 0;
  private lastLiveBuffer: Buffer | null = null;
  private lastLiveTargetKey = "";
  private liveUnchangedStreak = 0;
  private lastViewerInteractionAt = 0;
  private lastActionEventId = "";
  private lastActionAt = 0;
  private cachedDiagnosticsByHours = new Map<number, { summary: AuditSummary; at: number }>();

  constructor(options?: HandsSidecarOptions) {
    const envPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
      ? Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT, 10)
      : NaN;
    this.portRequested =
      options?.port ?? (Number.isFinite(envPort) ? envPort : 48120);
    const rawToken =
      options?.token ??
      process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ??
      process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ??
      process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ??
      "";
    const trimmedToken = typeof rawToken === "string" ? rawToken.trim() : "";
    // Fail-closed: never run unauthenticated even when token env var is unset or empty string.
    if (trimmedToken.length > 0) {
      this.token = trimmedToken;
      this.tokenAutoGenerated = false;
    } else {
      this.token = crypto.randomBytes(24).toString("base64url");
      this.tokenAutoGenerated = true;
    }
    this.telemetry = options?.telemetry ?? new TelemetryStore();
    this.safety = options?.safety ?? new SafetyPolicyEngine(loadSafetyConfig());
    this.driverFactory =
      options?.driverFactory ?? (() => new StdioDriverClient({ instanceTag: "sidecar" }));
    this.writeServerInfo = options?.writeServerInfo ?? !process.env.NODE_TEST_CONTEXT;
    this.initialPpid = process.ppid;
    this.watchParentPid =
      options?.watchParentPid ??
      (process.platform !== "win32" && !process.env.NODE_TEST_CONTEXT && this.initialPpid > 1);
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

  public getToken(): string {
    return this.token;
  }

  public isTokenAutoGenerated(): boolean {
    return this.tokenAutoGenerated;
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

    // Prevent orphan sidecar processes after a host crash/restart (reparented to PID 1).
    if (this.watchParentPid && this.initialPpid > 1) {
      this.parentWatchTimer = setInterval(() => {
        if (this.stopped) return;
        if (process.ppid === 1 || !isPidAlive(this.initialPpid)) {
          void this.stop().finally(() => process.exit(0));
        }
      }, 5_000);
      this.parentWatchTimer.unref?.();
    }

    if (this.writeServerInfo) {
      try {
        const infoDir = path.join(os.homedir(), ".gemini", "antigravity-hands");
        fs.mkdirSync(infoDir, { recursive: true, mode: 0o700 });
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
    this.liveConfigGen += 1;
    this.clearLiveTimer();
    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = null;
    }
    if (this.parentWatchTimer) {
      clearInterval(this.parentWatchTimer);
      this.parentWatchTimer = null;
    }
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
        if (fs.existsSync(this.serverInfoPath)) {
          const parsed = JSON.parse(fs.readFileSync(this.serverInfoPath, "utf8")) as { pid?: number };
          if (parsed?.pid === process.pid) {
            fs.rmSync(this.serverInfoPath, { force: true });
          }
        }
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
    if (this.stopped) {
      throw new HandsError({
        code: "driver_unavailable",
        message: "Sidecar server is stopped.",
        retryable: false,
      });
    }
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
          this.cachedDiagnosticsByHours.clear();
        });
      }
      this.driver = drv;
    }
    return this.driver;
  }

  private getDiagnosticsCached(forceRefresh = false, hours = 24): AuditSummary {
    const now = Date.now();
    const cached = this.cachedDiagnosticsByHours.get(hours);
    if (!forceRefresh && cached && now - cached.at < 3000) {
      return cached.summary;
    }
    const summary = this.telemetry.audit.summarize({ hours, maxRecentIssues: 15 });
    if (this.cachedDiagnosticsByHours.size > 6) {
      const first = this.cachedDiagnosticsByHours.keys().next().value;
      if (first !== undefined) this.cachedDiagnosticsByHours.delete(first);
    }
    this.cachedDiagnosticsByHours.set(hours, { summary, at: now });
    return summary;
  }

  private validateHost(req: IncomingMessage): boolean {
    const host = typeof req.headers.host === "string" ? req.headers.host.trim().toLowerCase() : "";
    if (!host) return true;
    const port = this.boundPort || this.portRequested;
    const allowed = new Set([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
      ...(port === 80 ? ["127.0.0.1", "localhost", "[::1]"] : []),
    ]);
    return allowed.has(host);
  }

  private getAllowedOrigin(req: IncomingMessage): string | null | "invalid" {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (!origin) return null;
    const port = this.boundPort || this.portRequested;
    const low = origin.toLowerCase();
    if (
      low === `http://127.0.0.1:${port}` ||
      low === `http://localhost:${port}` ||
      low === `http://[::1]:${port}`
    ) {
      return origin;
    }
    return "invalid";
  }

  private validateToken(req: IncomingMessage, url: URL): boolean {
    if (!this.token) return false;
    const headerVal = req.headers["x-sidecar-token"];
    const provided =
      (typeof headerVal === "string" ? headerVal.trim() : "") ||
      url.searchParams.get("token")?.trim() ||
      "";
    if (!provided) return false;
    const expectedBuf = Buffer.from(this.token, "utf8");
    const providedBuf = Buffer.from(provided, "utf8");
    if (expectedBuf.length !== providedBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, providedBuf);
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
    const isLockedOrProtected = Boolean(
      this.liveLastError && /display is locked|screen.*locked|off-console|protected app/i.test(this.liveLastError)
    );
    const now = Date.now();
    const lastActivity = Math.max(this.lastActionAt, this.lastViewerInteractionAt);
    const recentlyActive = state.active || (lastActivity > 0 && now - lastActivity < 10_000);
    const deepIdle =
      !recentlyActive &&
      this.liveUnchangedStreak >= 5 &&
      (lastActivity === 0 || now - lastActivity >= 90_000);
    const errorBackoffMs =
      this.liveConsecutiveErrors > 0
        ? Math.min(30_000, this.liveDeepIdleIntervalMs * Math.pow(2, Math.min(4, this.liveConsecutiveErrors - 1)))
        : 0;
    const intervalMs = isLockedOrProtected
      ? 15_000
      : isPermError
        ? 15_000
        : errorBackoffMs > 0
          ? errorBackoffMs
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

      const gen = this.liveConfigGen;
      const pinned = this.livePinnedApp !== null;
      const rawTargetApp = (pinned ? this.livePinnedApp : state.current_app) ?? undefined;
      const rawTargetWindowId = (pinned ? this.livePinnedWindowId : state.current_window_id) ?? undefined;

      // Never capture protected/credential apps in live preview
      if (rawTargetApp && !this.safety.checkApp(rawTargetApp).allowed) {
        const pausedMsg = "Live preview paused: protected app is active";
        if (this.liveLastError !== pausedMsg) {
          this.liveLastError = pausedMsg;
          this.broadcastNow(state);
        }
        return;
      }

      const rawKey = `${rawTargetApp ?? ""}:${rawTargetWindowId ?? ""}`;
      if (this.staleTargetKey !== null && this.staleTargetKey !== rawKey) {
        this.staleTargetKey = null;
        this.staleWindowOnly = false;
      }
      const targetApp = !pinned && this.staleTargetKey === rawKey && !this.staleWindowOnly ? undefined : rawTargetApp;
      const targetWindowId = !pinned && this.staleTargetKey === rawKey ? undefined : rawTargetWindowId;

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
        return /window_not_found|window_not_visible|no window found|no running window|no visible desktop windows|blank\/black|window.*not visible/i.test(
          msg
        );
      };

      const isLockedErr = (err: unknown): boolean => {
        const msg = err instanceof Error ? err.message : String(err);
        return /display is locked|screen.*locked|off-console/i.test(msg);
      };

      let shot: ScreenshotResult;
      try {
        shot = await grab(targetApp, targetWindowId);
      } catch (firstErr) {
        if (gen !== this.liveConfigGen || this.stopped) return;
        if (isLockedErr(firstErr)) throw firstErr;
        const isStaleWin = isStaleWindowErr(firstErr);
        if (targetWindowId !== undefined && isStaleWin) {
          if (pinned && gen === this.liveConfigGen) this.livePinnedWindowId = null;
          try {
            shot = await grab(targetApp, undefined);
            if (!pinned) {
              this.staleTargetKey = rawKey;
              this.staleWindowOnly = true;
            }
          } catch (secondErr) {
            if (targetApp && !pinned && isStaleWindowErr(secondErr)) {
              shot = await grab(undefined, undefined);
              this.staleTargetKey = rawKey;
              this.staleWindowOnly = false;
            } else {
              throw secondErr;
            }
          }
        } else if (targetApp && !pinned && isStaleWin) {
          shot = await grab(undefined, undefined);
          this.staleTargetKey = rawKey;
          this.staleWindowOnly = false;
        } else {
          throw firstErr;
        }
      }

      if (this.stopped || gen !== this.liveConfigGen || !this.liveStreamEnabled) return;

      // Post-capture safety check (protects against frontmost fallback grabbing a credential app)
      if (shot.app && !this.safety.checkApp(shot.app).allowed) {
        const pausedMsg = "Live preview paused: protected app is active";
        if (this.liveLastError !== pausedMsg) {
          this.liveLastError = pausedMsg;
          this.broadcastNow(this.telemetry.readState());
        }
        return;
      }

      const hadError = this.liveLastError !== null;
      this.liveLastError = null;
      this.liveConsecutiveErrors = 0;
      this.liveLastCaptureMs = Date.now() - started;

      const latencyThresholdMs = this.liveFramesStreamed === 0 ? 2500 : 1200;
      const isFastCircuitSkip = shot.sck_circuit_open === true && this.liveLastCaptureMs <= latencyThresholdMs;
      if (
        !isFastCircuitSkip &&
        (shot.capture_backend === "screencapture" ||
          shot.sck_timed_out === true ||
          this.liveLastCaptureMs > latencyThresholdMs)
      ) {
        const throttleMs = shot.sck_circuit_open || this.liveUnchangedStreak >= 5 ? 5 * 60_000 : 60_000;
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
            summary: `Live preview degraded (${this.liveLastCaptureMs}ms, backend=${shot.capture_backend ?? "unknown"}${shot.sck_circuit_open ? ", sck_circuit_open" : shot.sck_timed_out ? ", sck_timeout" : ""})`,
          },
          { throttleKey: "sidecar:live_capture_degraded", throttleMs }
        );
        this.cachedDiagnosticsByHours.clear();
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
      this.liveConsecutiveErrors += 1;
      const isLocked = /display is locked|screen.*locked|off-console/i.test(msg);
      if (!isLocked) {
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
        this.cachedDiagnosticsByHours.clear();
      }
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
      fs.mkdirSync(this.telemetry.dir, { recursive: true, mode: 0o700 });
      this.watcher = fs.watch(this.telemetry.dir, (_eventType, filename) => {
        if (typeof filename === "string" && (filename.includes(".tmp.") || filename.endsWith(".lock"))) {
          return;
        }
        if (this.watchDebounceTimer) return;
        this.watchDebounceTimer = setTimeout(() => {
          this.watchDebounceTimer = null;
          checkAndBroadcast();
        }, 50);
        this.watchDebounceTimer.unref?.();
      });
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
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");

    if (!this.validateHost(req)) {
      this.sendJson(res, { error: "Forbidden host" }, 403);
      return;
    }

    const allowedOrigin = this.getAllowedOrigin(req);
    if (allowedOrigin === "invalid") {
      this.sendJson(res, { error: "Forbidden origin" }, 403);
      return;
    }
    if (allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token");
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://${BIND_HOST}:${this.boundPort || this.portRequested}`);
    const pathname = url.pathname || "/";

    // Static pages (GET) — only echo token into HTML after validating it
    if (method === "GET" && (pathname === "/" || pathname === "/ui.html")) {
      const tokenValid = this.validateToken(req, url);
      const convId = url.searchParams.get("conversationId")?.trim() || "";
      const html = tokenValid ? injectTokenIntoHtml(this.uiHtml, this.token, convId) : this.uiHtml;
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

    // All /api/* endpoints (including GET /api/frame, /api/state, /api/events, /api/windows) require a valid token.
    if (pathname.startsWith("/api/") && !this.validateToken(req, url)) {
      this.sendJson(res, { error: "unauthorized" }, 401);
      return;
    }

    // Require application/json on POST requests that carry a body or Content-Type header (blocks simple text/plain CSRF).
    if (method === "POST") {
      const rawCt = typeof req.headers["content-type"] === "string" ? req.headers["content-type"].trim().toLowerCase() : "";
      const hasBody =
        Number.parseInt(String(req.headers["content-length"] ?? "0"), 10) > 0 ||
        Boolean(req.headers["transfer-encoding"]);
      if ((rawCt && !rawCt.startsWith("application/json")) || (!rawCt && hasBody)) {
        this.sendJson(res, { error: "Content-Type must be application/json" }, 415);
        return;
      }
    }

    if (method === "GET" && pathname === "/api/state") {
      this.sendJson(res, this.formatStatePayload(this.telemetry.readState()));
      return;
    }

    if (method === "GET" && pathname === "/api/diagnostics") {
      const hoursParam = Number.parseFloat(url.searchParams.get("hours") ?? "24");
      const hours = Number.isFinite(hoursParam) && hoursParam > 0 ? Math.min(720, Math.round(hoursParam)) : 24;
      const summary = this.getDiagnosticsCached(false, hours);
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
      if (typeof body.app === "string" && body.app.trim()) {
        const verdict = this.safety.checkApp(body.app.trim());
        if (!verdict.allowed) {
          this.sendJson(res, { ok: false, error: verdict.reason ?? "Blocked app" }, 403);
          return;
        }
      }
      this.liveConfigGen += 1;
      this.staleTargetKey = null;
      this.staleWindowOnly = false;
      this.liveConsecutiveErrors = 0;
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
      const safeMime = frame.mimeType === "image/png" ? "image/png" : "image/jpeg";
      res.writeHead(200, {
        "Content-Type": safeMime,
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
        this.cachedDiagnosticsByHours.clear();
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

      if (app) {
        const preVerdict = this.safety.checkApp(app);
        if (!preVerdict.allowed) {
          this.sendJson(res, { ok: false, error: preVerdict.reason ?? "Blocked app" }, 403);
          return;
        }
      }

      try {
        const shot = await this.getDriver().call<ScreenshotResult>("screenshot", {
          app,
          window_id: windowId,
          annotate,
          format: "jpeg",
          max_width: 1280,
          languages: ["zh-Hans", "zh-Hant", "en-US"],
        });

        if (shot.app) {
          const postVerdict = this.safety.checkApp(shot.app);
          if (!postVerdict.allowed) {
            this.sendJson(res, { ok: false, error: postVerdict.reason ?? "Blocked app" }, 403);
            return;
          }
        }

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
        this.cachedDiagnosticsByHours.clear();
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
      const targetApp = typeof body.app === "string" ? body.app : undefined;
      if (targetApp) {
        const verdict = this.safety.checkApp(targetApp);
        if (!verdict.allowed) {
          this.sendJson(res, { ok: false, error: verdict.reason ?? "Blocked app" }, 403);
          return;
        }
      }
      const start = Date.now();
      try {
        const result = await this.getDriver().call<FocusAppResult>("focus_app", {
          app: targetApp,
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
  const displayUrl = sidecar.isTokenAutoGenerated()
    ? `${info.url}/?token=${encodeURIComponent(sidecar.getToken())}`
    : info.url;
  console.log(`[antigravity-hands sidecar] listening on ${displayUrl}`);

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
