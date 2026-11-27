import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  driver_info: TelemetryDriverInfo | null;
  stats: {
    total_ops: number;
    background_ops: number;
    blocked_ops: number;
    scripts_run: number;
  };
  latest_frame: TelemetryFrameMeta | null;
  events: TelemetryEvent[];
}

const MAX_EVENTS = 80;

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
    driver_info: null,
    stats: {
      total_ops: 0,
      background_ops: 0,
      blocked_ops: 0,
      scripts_run: 0,
    },
    latest_frame: null,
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

export class TelemetryStore {
  public readonly dir: string;
  public readonly statePath: string;
  public readonly framePath: string;
  public readonly enabled: boolean;

  constructor(options?: { dir?: string; enabled?: boolean }) {
    const runningUnderNodeTest = Boolean(process.env.NODE_TEST_CONTEXT);
    const hasExplicitDir = Boolean(options?.dir || process.env.ANTIGRAVITY_HANDS_TELEMETRY_DIR);
    this.enabled = options?.enabled ?? (!runningUnderNodeTest || hasExplicitDir);
    this.dir = options?.dir ?? getDefaultTelemetryDir();
    this.statePath = path.join(this.dir, "state.json");
    this.framePath = path.join(this.dir, "latest-frame.bin");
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
      return {
        ...base,
        ...parsed,
        stats: {
          ...base.stats,
          ...(parsed.stats ?? {}),
        },
        events: Array.isArray(parsed.events) ? parsed.events.slice(-MAX_EVENTS) : [],
      };
    } catch {
      return createEmptyState();
    }
  }

  public readFrame(): { buffer: Buffer; mimeType: string } | null {
    if (!this.enabled) return null;
    try {
      if (!fs.existsSync(this.framePath)) return null;
      const state = this.readState();
      const buffer = fs.readFileSync(this.framePath);
      const mimeType = state.latest_frame?.mime_type ?? "image/jpeg";
      return { buffer, mimeType };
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

  public updateDriverInfo(health: DriverHealth): void {
    this.update((s) => {
      s.driver_info = {
        driver: health.driver,
        version: health.version,
        os: health.os,
        arch: health.arch,
        os_version: health.os_version,
        permissions: { ...health.permissions },
        capabilities: [...health.capabilities],
      };
      if (health.emergency_stopped && !s.emergency_stopped) {
        s.emergency_stopped = true;
        s.emergency_reason = "Triggered by Esc / mouse takeover";
      }
    });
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

  public recordEvent(
    input: Omit<TelemetryEvent, "id" | "ts"> & {
      window_id?: number | null;
      increment_scripts?: boolean;
      click_point?: { x: number; y: number };
    }
  ): TelemetryState {
    return this.update((s) => {
      const ev: TelemetryEvent = {
        id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        ts: new Date().toISOString(),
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
    dataBase64: string
  ): TelemetryFrameMeta | null {
    if (!this.enabled) return null;
    try {
      const buf = Buffer.from(dataBase64, "base64");
      atomicWrite(this.framePath, buf);
      const frameMeta: TelemetryFrameMeta = {
        ...meta,
        id: `fr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        ts: new Date().toISOString(),
      };
      this.update((s) => {
        s.latest_frame = frameMeta;
        if (meta.app) s.current_app = meta.app;
        if (meta.window_title) s.current_window_title = meta.window_title;
      });
      return frameMeta;
    } catch {
      return null;
    }
  }

  public clearHistory(): TelemetryState {
    return this.update((s) => {
      s.events = [];
      s.stats = {
        total_ops: 0,
        background_ops: 0,
        blocked_ops: 0,
        scripts_run: 0,
      };
    });
  }
}
