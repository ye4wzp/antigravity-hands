import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AuditLogger,
  type AnomalyCode,
  type AuditSeverity,
  type AuditSource,
} from "../diagnostics/audit.js";
import type { DriverHealth, Rect } from "../types.js";

export type TelemetryEventMode =
  | "background"
  | "foreground"
  | "observe"
  | "script"
  | "blocked"
  | "system";

export interface TelemetryEvent {
  id: string;
  ts: string;
  tool: string;
  mode: TelemetryEventMode;
  app?: string | null;
  window_title?: string | null;
  summary: string;
  duration_ms?: number;
  ok: boolean;
  error_code?: string;
}

export interface TelemetryFrameMeta {
  id: string;
  ts: string;
  app: string | null;
  window_title: string | null;
  mime_type: string;
  width: number;
  height: number;
  logical_bounds?: Rect;
  annotated: boolean;
  marks_count: number;
  click_point?: { x: number; y: number };
  is_live?: boolean;
}

export interface TelemetryDriverInfo {
  driver: string;
  version: string;
  os: string;
  arch: string;
  os_version: string;
  permissions: {
    accessibility: boolean;
    screen_recording: boolean;
  };
  capabilities: string[];
  rss_mb?: number;
  sck_circuit_open?: boolean;
}

export interface RuntimePolicyState {
  read_only: boolean;
  temp_allowed_apps: string[];
}

export interface TelemetryState {
  version: number;
  updated_at: string;
  active: boolean;
  active_action: string | null;
  current_app: string | null;
  current_window_title: string | null;
  current_window_id: number | null;
  emergency_stopped: boolean;
  emergency_reason: string | null;
  runtime_policy: RuntimePolicyState;
  driver_info: TelemetryDriverInfo | null;
  stats: {
    total_ops: number;
    background_ops: number;
    blocked_ops: number;
    scripts_run: number;
  };
  latest_frame: TelemetryFrameMeta | null;
  frame_history: TelemetryFrameMeta[];
  events: TelemetryEvent[];
}

const MAX_EVENTS = 80;
const MAX_FRAME_HISTORY = 12;

export function getDefaultTelemetryDir(): string {
  const override = process.env.ANTIGRAVITY_HANDS_TELEMETRY_DIR?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".gemini", "antigravity-hands", "telemetry");
}

function createEmptyState(): TelemetryState {
  return {
    version: 0,
    updated_at: new Date().toISOString(),
    active: false,
    active_action: null,
    current_app: null,
    current_window_title: null,
    current_window_id: null,
    emergency_stopped: false,
    emergency_reason: null,
    runtime_policy: {
      read_only: false,
      temp_allowed_apps: [],
    },
    driver_info: null,
    stats: {
      total_ops: 0,
      background_ops: 0,
      blocked_ops: 0,
      scripts_run: 0,
    },
    latest_frame: null,
    frame_history: [],
    events: [],
  };
}

function atomicWrite(filePath: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, filePath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
  }
}

function isSafeFrameId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{3,64}$/.test(id);
}

export class TelemetryStore {
  public readonly dir: string;
  public readonly statePath: string;
  public readonly framePath: string;
  public readonly framesDir: string;
  public readonly enabled: boolean;
  public readonly audit: AuditLogger;

  constructor(options?: {
    dir?: string;
    enabled?: boolean;
    audit?: AuditLogger;
    auditDir?: string;
  }) {
    const runningUnderNodeTest = Boolean(process.env.NODE_TEST_CONTEXT);
    const hasExplicitDir = Boolean(options?.dir || process.env.ANTIGRAVITY_HANDS_TELEMETRY_DIR);
    this.enabled = options?.enabled ?? (!runningUnderNodeTest || hasExplicitDir);
    this.dir = options?.dir ?? getDefaultTelemetryDir();
    this.statePath = path.join(this.dir, "state.json");
    this.framePath = path.join(this.dir, "latest-frame.bin");
    this.framesDir = path.join(this.dir, "frames");
    this.audit =
      options?.audit ??
      new AuditLogger({
        dir: options?.auditDir,
        enabled: options?.auditDir ? true : undefined,
      });
  }

  public readState(): TelemetryState {
    if (!this.enabled) return createEmptyState();
    try {
      if (!fs.existsSync(this.statePath)) {
        return createEmptyState();
      }
      const raw = fs.readFileSync(this.statePath, "utf8");
      if (!raw.trim()) return createEmptyState();
      const parsed = JSON.parse(raw) as Partial<TelemetryState>;
      const base = createEmptyState();
      const history = Array.isArray(parsed.frame_history)
        ? parsed.frame_history.slice(-MAX_FRAME_HISTORY)
        : parsed.latest_frame
          ? [parsed.latest_frame]
          : [];
      return {
        ...base,
        ...parsed,
        runtime_policy: {
          read_only: Boolean(parsed.runtime_policy?.read_only),
          temp_allowed_apps: Array.isArray(parsed.runtime_policy?.temp_allowed_apps)
            ? parsed.runtime_policy!.temp_allowed_apps.filter((a) => typeof a === "string" && a.trim().length > 0)
            : [],
        },
        stats: {
          ...base.stats,
          ...(parsed.stats ?? {}),
        },
        frame_history: history,
        events: Array.isArray(parsed.events) ? parsed.events.slice(-MAX_EVENTS) : [],
      };
    } catch {
      return createEmptyState();
    }
  }

  public readFrame(frameId?: string): { buffer: Buffer; mimeType: string } | null {
    if (!this.enabled) return null;
    try {
      const state = this.readState();
      if (frameId && isSafeFrameId(frameId)) {
        if (state.latest_frame?.id === frameId && fs.existsSync(this.framePath)) {
          return {
            buffer: fs.readFileSync(this.framePath),
            mimeType: state.latest_frame.mime_type ?? "image/jpeg",
          };
        }
        const histFile = path.join(this.framesDir, `${frameId}.bin`);
        if (fs.existsSync(histFile)) {
          const meta = state.frame_history.find((f) => f.id === frameId);
          return {
            buffer: fs.readFileSync(histFile),
            mimeType: meta?.mime_type ?? "image/jpeg",
          };
        }
      }
      if (!fs.existsSync(this.framePath)) return null;
      return {
        buffer: fs.readFileSync(this.framePath),
        mimeType: state.latest_frame?.mime_type ?? "image/jpeg",
      };
    } catch {
      return null;
    }
  }

  public update(mutator: (state: TelemetryState) => void): TelemetryState {
    if (!this.enabled) return createEmptyState();
    const state = this.readState();
    mutator(state);
    state.version += 1;
    state.updated_at = new Date().toISOString();
    if (state.events.length > MAX_EVENTS) {
      state.events = state.events.slice(-MAX_EVENTS);
    }
    if (state.frame_history.length > MAX_FRAME_HISTORY) {
      state.frame_history = state.frame_history.slice(-MAX_FRAME_HISTORY);
    }
    try {
      atomicWrite(this.statePath, JSON.stringify(state, null, 2));
    } catch {
      // Telemetry must never crash desktop automation
    }
    return state;
  }

  public setActive(active: boolean, action: string | null = null, app?: string | null): void {
    this.update((s) => {
      s.active = active;
      s.active_action = active ? action : null;
      if (app !== undefined && app !== null) {
        s.current_app = app;
      }
    });
  }

  public updateDriverInfo(health: DriverHealth, source: AuditSource = "mcp"): void {
    this.update((s) => {
      s.driver_info = {
        driver: health.driver,
        version: health.version,
        os: health.os,
        arch: health.arch,
        os_version: health.os_version,
        permissions: { ...health.permissions },
        capabilities: [...health.capabilities],
        rss_mb: health.rss_mb,
        sck_circuit_open: health.sck_circuit_open,
      };
      if (health.emergency_stopped && !s.emergency_stopped) {
        s.emergency_stopped = true;
        s.emergency_reason = "Triggered by Esc / mouse takeover";
      }
    });

    this.checkDriverHealthAnomalies(health, source);
  }

  public checkDriverHealthAnomalies(health: DriverHealth, source: AuditSource = "driver"): void {
    const rssWarnThresholdMb = 250;
    const highMem = typeof health.rss_mb === "number" && health.rss_mb > rssWarnThresholdMb;
    const circuitOpen = health.sck_circuit_open === true;
    if (!highMem && !circuitOpen) return;

    const reasons: string[] = [];
    if (highMem) reasons.push(`driver RSS=${health.rss_mb}MB (>${rssWarnThresholdMb}MB)`);
    if (circuitOpen) reasons.push("ScreenCaptureKit circuit breaker open (fell back to CLI)");

    this.audit.record(
      {
        source,
        tool: "driver_health",
        mode: "system",
        ok: true,
        severity: "warn",
        anomalies: ["driver_resource_warn"],
        summary: reasons.join("; "),
        meta: {
          ...(typeof health.rss_mb === "number" ? { rss_mb: health.rss_mb } : {}),
          ...(circuitOpen ? { sck_circuit_open: true } : {}),
        },
      },
      { throttleKey: `driver_resource_warn:${source}`, throttleMs: 5 * 60 * 1000 }
    );
  }

  public setEmergencyStop(stopped: boolean, reason?: string): TelemetryState {
    return this.update((s) => {
      s.emergency_stopped = stopped;
      s.emergency_reason = stopped ? (reason ?? "Emergency stop active") : null;
      if (stopped) {
        s.active = false;
        s.active_action = null;
      }
      s.events.push({
        id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        ts: new Date().toISOString(),
        tool: stopped ? "emergency_stop" : "reset_stop",
        mode: "system",
        app: s.current_app,
        summary: stopped
          ? reason ?? "Emergency stop engaged"
          : reason ?? "Emergency stop cleared — ready",
        ok: true,
      });
    });
  }

  public isEmergencyStopRequested(): boolean {
    if (!this.enabled) return false;
    return this.readState().emergency_stopped;
  }

  public isReadOnlyMode(): boolean {
    if (!this.enabled) return false;
    return this.readState().runtime_policy.read_only;
  }

  public getTempAllowedApps(): string[] {
    if (!this.enabled) return [];
    return this.readState().runtime_policy.temp_allowed_apps;
  }

  public updateRuntimePolicy(patch: {
    read_only?: boolean;
    add_allowed_app?: string;
    remove_allowed_app?: string;
  }): TelemetryState {
    return this.update((s) => {
      const notes: string[] = [];
      if (typeof patch.read_only === "boolean" && patch.read_only !== s.runtime_policy.read_only) {
        s.runtime_policy.read_only = patch.read_only;
        notes.push(patch.read_only ? "Read-Only Observe Mode ENABLED" : "Read-Only Observe Mode disabled");
      }
      if (typeof patch.add_allowed_app === "string") {
        const cleaned = patch.add_allowed_app.trim();
        if (cleaned && !s.runtime_policy.temp_allowed_apps.some((a) => a.toLowerCase() === cleaned.toLowerCase())) {
          s.runtime_policy.temp_allowed_apps.push(cleaned);
          notes.push(`Allowlisted app: ${cleaned}`);
        }
      }
      if (typeof patch.remove_allowed_app === "string") {
        const target = patch.remove_allowed_app.trim().toLowerCase();
        const before = s.runtime_policy.temp_allowed_apps.length;
        s.runtime_policy.temp_allowed_apps = s.runtime_policy.temp_allowed_apps.filter(
          (a) => a.toLowerCase() !== target
        );
        if (s.runtime_policy.temp_allowed_apps.length !== before) {
          notes.push(`Removed allowlisted app: ${patch.remove_allowed_app.trim()}`);
        }
      }
      if (notes.length > 0) {
        s.events.push({
          id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          ts: new Date().toISOString(),
          tool: "policy_update",
          mode: "system",
          app: s.current_app,
          summary: notes.join(" · "),
          ok: true,
        });
      }
    });
  }

  public recordEvent(
    input: Omit<TelemetryEvent, "id" | "ts"> & {
      window_id?: number | null;
      increment_scripts?: boolean;
      click_point?: { x: number; y: number };
      source?: AuditSource;
      severity?: AuditSeverity;
      anomalies?: AnomalyCode[];
      meta?: Record<string, string | number | boolean>;
      skip_audit?: boolean;
    }
  ): TelemetryState {
    const nowIso = new Date().toISOString();
    if (!input.skip_audit) {
      this.audit.record({
        ts: nowIso,
        source: input.source ?? (input.mode === "script" ? "script" : "mcp"),
        tool: input.tool,
        mode: input.mode,
        app: input.app,
        window_id: input.window_id,
        duration_ms: input.duration_ms,
        ok: input.ok,
        severity: input.severity,
        error_code: input.error_code,
        anomalies: input.anomalies,
        summary: input.summary,
        meta: input.meta,
      });
    }
    return this.update((s) => {
      const ev: TelemetryEvent = {
        id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        ts: nowIso,
        tool: input.tool,
        mode: input.mode,
        app: input.app ?? s.current_app,
        window_title: input.window_title ?? s.current_window_title,
        summary: input.summary,
        duration_ms: input.duration_ms,
        ok: input.ok,
        error_code: input.error_code,
      };
      s.events.push(ev);

      if (input.app) s.current_app = input.app;
      if (input.window_title) s.current_window_title = input.window_title;
      if (typeof input.window_id === "number") s.current_window_id = input.window_id;

      if (input.mode !== "system") {
        s.stats.total_ops += 1;
      }
      if (input.mode === "background" && input.ok) {
        s.stats.background_ops += 1;
      }
      if (input.mode === "blocked") {
        s.stats.blocked_ops += 1;
      }
      if (input.increment_scripts) {
        s.stats.scripts_run += 1;
      }
      if (input.click_point && s.latest_frame) {
        s.latest_frame = {
          ...s.latest_frame,
          click_point: input.click_point,
        };
        if (s.frame_history.length > 0) {
          const lastIdx = s.frame_history.length - 1;
          if (s.frame_history[lastIdx]!.id === s.latest_frame.id) {
            s.frame_history[lastIdx] = { ...s.latest_frame };
          }
        }
      }
      if (input.error_code === "emergency_stop") {
        s.emergency_stopped = true;
        s.emergency_reason = input.summary;
        s.active = false;
        s.active_action = null;
      }
    });
  }

  public recordFrame(
    meta: Omit<TelemetryFrameMeta, "id" | "ts">,
    dataBase64: string,
    options?: { saveToHistory?: boolean; updateCurrentApp?: boolean }
  ): TelemetryFrameMeta | null {
    if (!this.enabled) return null;
    try {
      const saveToHistory = options?.saveToHistory !== false;
      const updateCurrentApp = options?.updateCurrentApp !== false;
      const buf = Buffer.from(dataBase64, "base64");
      const frameId = `${saveToHistory ? "fr" : "lv"}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      atomicWrite(this.framePath, buf);
      if (saveToHistory) {
        atomicWrite(path.join(this.framesDir, `${frameId}.bin`), buf);
      }

      const frameMeta: TelemetryFrameMeta = {
        ...meta,
        id: frameId,
        ts: new Date().toISOString(),
      };
      const updated = this.update((s) => {
        s.latest_frame = frameMeta;
        if (saveToHistory) {
          s.frame_history.push(frameMeta);
          if (s.frame_history.length > MAX_FRAME_HISTORY) {
            s.frame_history = s.frame_history.slice(-MAX_FRAME_HISTORY);
          }
        }
        if (updateCurrentApp) {
          if (meta.app) s.current_app = meta.app;
          if (meta.window_title) s.current_window_title = meta.window_title;
        }
      });
      if (saveToHistory) {
        this.pruneOldFrameFiles(updated.frame_history);
      }
      return frameMeta;
    } catch {
      return null;
    }
  }

  private pruneOldFrameFiles(kept: TelemetryFrameMeta[]): void {
    try {
      if (!fs.existsSync(this.framesDir)) return;
      const keepSet = new Set(kept.map((f) => `${f.id}.bin`));
      for (const name of fs.readdirSync(this.framesDir)) {
        if (!keepSet.has(name)) {
          fs.rmSync(path.join(this.framesDir, name), { force: true });
        }
      }
    } catch {
      // ignore pruning errors
    }
  }

  public clearHistory(): TelemetryState {
    try {
      fs.rmSync(this.framesDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return this.update((s) => {
      s.events = [];
      s.frame_history = s.latest_frame ? [s.latest_frame] : [];
      s.stats = {
        total_ops: 0,
        background_ops: 0,
        blocked_ops: 0,
        scripts_run: 0,
      };
    });
  }
}
