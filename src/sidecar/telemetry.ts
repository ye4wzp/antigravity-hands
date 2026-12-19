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
const MANAGED_FRAME_FILE_RE = /^(?:fr|lv)-[a-zA-Z0-9_-]{3,64}\.bin$/;
const FRAME_PRUNE_GRACE_MS = 5_000;
const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 600;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

interface ControlState {
  emergency_stopped: boolean;
  emergency_reason: string | null;
  runtime_policy: RuntimePolicyState;
}

function createEmptyControl(): ControlState {
  return {
    emergency_stopped: false,
    emergency_reason: null,
    runtime_policy: {
      read_only: false,
      temp_allowed_apps: [],
    },
  };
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

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(SLEEP_ARR, 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback
    }
  }
}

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
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, data, { mode: 0o600 });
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
  public readonly controlPath: string;
  public readonly lockPath: string;
  public readonly framePath: string;
  public readonly framesDir: string;
  public readonly enabled: boolean;
  public readonly audit: AuditLogger;
  private lastKnownState: TelemetryState | null = null;
  private lastKnownControl: ControlState | null = null;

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
    this.controlPath = path.join(this.dir, "control.json");
    this.lockPath = path.join(this.dir, ".state.lock");
    this.framePath = path.join(this.dir, "latest-frame.bin");
    this.framesDir = path.join(this.dir, "frames");
    this.audit =
      options?.audit ??
      new AuditLogger({
        dir: options?.auditDir,
        enabled: options?.auditDir ? true : undefined,
      });
  }

  private withLock<T>(fn: () => T): { acquired: boolean; value?: T } {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } catch {
      return { acquired: false };
    }
    const deadline = Date.now() + LOCK_WAIT_MS;
    let fd: number | null = null;
    while (fd === null) {
      try {
        fd = fs.openSync(this.lockPath, "wx", 0o600);
        fs.writeFileSync(fd, `${process.pid}\n`, "utf8");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") {
          return { acquired: false };
        }
        // Reclaim stale lock left by a crashed process
        try {
          const st = fs.statSync(this.lockPath);
          const age = Date.now() - st.mtimeMs;
          let ownerDead = false;
          try {
            const rawPid = fs.readFileSync(this.lockPath, "utf8").trim();
            if (/^\d+$/.test(rawPid)) {
              const ownerPid = Number.parseInt(rawPid, 10);
              if (ownerPid !== process.pid && !isPidAlive(ownerPid)) {
                ownerDead = true;
              }
            }
          } catch {
            // ignore
          }
          if (ownerDead || age > LOCK_STALE_MS) {
            fs.rmSync(this.lockPath, { force: true });
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          return { acquired: false };
        }
        sleepSyncMs(8);
      }
    }
    try {
      return { acquired: true, value: fn() };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      try {
        fs.rmSync(this.lockPath, { force: true });
      } catch {
        // ignore
      }
    }
  }

  private normalizePolicy(raw: unknown): RuntimePolicyState {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { read_only: false, temp_allowed_apps: [] };
    }
    const obj = raw as Partial<RuntimePolicyState>;
    return {
      read_only: Boolean(obj.read_only),
      temp_allowed_apps: Array.isArray(obj.temp_allowed_apps)
        ? obj.temp_allowed_apps.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
        : [],
    };
  }

  private readStateFile(): { state: TelemetryState; ok: boolean; missing: boolean } {
    try {
      const raw = fs.readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { state: createEmptyState(), ok: false, missing: false };
      }
      const p = parsed as Partial<TelemetryState>;
      const base = createEmptyState();
      const history = Array.isArray(p.frame_history)
        ? p.frame_history.slice(-MAX_FRAME_HISTORY)
        : p.latest_frame
          ? [p.latest_frame]
          : [];
      const merged: TelemetryState = {
        ...base,
        ...p,
        runtime_policy: this.normalizePolicy(p.runtime_policy),
        stats: {
          ...base.stats,
          ...(p.stats && typeof p.stats === "object" ? p.stats : {}),
        },
        frame_history: history,
        events: Array.isArray(p.events) ? p.events.slice(-MAX_EVENTS) : [],
      };
      this.lastKnownState = merged;
      return { state: merged, ok: true, missing: false };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { state: createEmptyState(), ok: true, missing: true };
      }
      return { state: createEmptyState(), ok: false, missing: false };
    }
  }

  private readControlFile(legacyState?: { state: TelemetryState; ok: boolean }): {
    control: ControlState;
    ok: boolean;
    missing: boolean;
  } {
    try {
      const raw = fs.readFileSync(this.controlPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { control: createEmptyControl(), ok: false, missing: false };
      }
      const p = parsed as Partial<ControlState>;
      const ctrl: ControlState = {
        emergency_stopped: Boolean(p.emergency_stopped),
        emergency_reason: typeof p.emergency_reason === "string" ? p.emergency_reason : null,
        runtime_policy: this.normalizePolicy(p.runtime_policy),
      };
      this.lastKnownControl = ctrl;
      return { control: ctrl, ok: true, missing: false };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        // Backward compatibility with pre-control.json state.json
        const st = legacyState ?? this.readStateFile();
        if (!st.ok) {
          return { control: createEmptyControl(), ok: false, missing: false };
        }
        const ctrl: ControlState = {
          emergency_stopped: Boolean(st.state.emergency_stopped),
          emergency_reason: typeof st.state.emergency_reason === "string" ? st.state.emergency_reason : null,
          runtime_policy: this.normalizePolicy(st.state.runtime_policy),
        };
        this.lastKnownControl = ctrl;
        return { control: ctrl, ok: true, missing: true };
      }
      return { control: createEmptyControl(), ok: false, missing: false };
    }
  }

  public readState(): TelemetryState {
    if (!this.enabled) return createEmptyState();
    const stRes = this.readStateFile();
    const base = stRes.ok ? stRes.state : (this.lastKnownState ? { ...this.lastKnownState } : createEmptyState());
    const ctrlRes = this.readControlFile(stRes);
    const ctrl = ctrlRes.ok ? ctrlRes.control : this.lastKnownControl;
    if (ctrl) {
      base.emergency_stopped = ctrl.emergency_stopped;
      base.emergency_reason = ctrl.emergency_reason;
      base.runtime_policy = {
        read_only: ctrl.runtime_policy.read_only,
        temp_allowed_apps: [...ctrl.runtime_policy.temp_allowed_apps],
      };
    }
    return base;
  }

  public readFrame(frameId?: string): { buffer: Buffer; mimeType: string } | null {
    if (!this.enabled) return null;
    try {
      const state = this.readState();
      if (frameId !== undefined) {
        if (!isSafeFrameId(frameId)) return null;
        // Prefer immutable per-frame file to avoid torn reads against mutable latest-frame.bin
        const histFile = path.join(this.framesDir, `${frameId}.bin`);
        if (fs.existsSync(histFile)) {
          const meta = state.frame_history.find((f) => f.id === frameId);
          return {
            buffer: fs.readFileSync(histFile),
            mimeType: meta?.mime_type ?? "image/jpeg",
          };
        }
        if (state.latest_frame?.id === frameId && fs.existsSync(this.framePath)) {
          return {
            buffer: fs.readFileSync(this.framePath),
            mimeType: state.latest_frame.mime_type ?? "image/jpeg",
          };
        }
        // Never silently return a different frame when an explicit frameId is missing
        return null;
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

  private updateLocked(
    mutator: (state: TelemetryState) => void,
    afterWrite?: (state: TelemetryState) => void
  ): { state: TelemetryState; written: boolean } {
    const locked = this.withLock(() => {
      const stRes = this.readStateFile();
      // Fail-closed: if state.json exists but cannot be read/parsed, abort instead of overwriting
      // with an empty state (which would wipe history and trigger cascading frame deletion).
      if (!stRes.ok) {
        return { state: this.readState(), written: false };
      }
      const ctrlRes = this.readControlFile(stRes);
      const state = stRes.state;
      if (ctrlRes.ok) {
        state.emergency_stopped = ctrlRes.control.emergency_stopped;
        state.emergency_reason = ctrlRes.control.emergency_reason;
        state.runtime_policy = {
          read_only: ctrlRes.control.runtime_policy.read_only,
          temp_allowed_apps: [...ctrlRes.control.runtime_policy.temp_allowed_apps],
        };
      }
      mutator(state);
      // Preserve authoritative control.json flags inside state.json snapshot (only updateControl mutates them)
      if (ctrlRes.ok) {
        state.emergency_stopped = ctrlRes.control.emergency_stopped;
        state.emergency_reason = ctrlRes.control.emergency_reason;
        state.runtime_policy = {
          read_only: ctrlRes.control.runtime_policy.read_only,
          temp_allowed_apps: [...ctrlRes.control.runtime_policy.temp_allowed_apps],
        };
      }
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
        this.lastKnownState = state;
        afterWrite?.(state);
        return { state, written: true };
      } catch {
        return { state, written: false };
      }
    });
    if (!locked.acquired || !locked.value) {
      return { state: this.readState(), written: false };
    }
    return locked.value;
  }

  public update(mutator: (state: TelemetryState) => void): TelemetryState {
    if (!this.enabled) return createEmptyState();
    return this.updateLocked(mutator).state;
  }

  private updateControl(
    mutator: (ctrl: ControlState) => void,
    options?: { allowRecoverOnCorrupt?: boolean; eventMutator?: (state: TelemetryState) => void }
  ): TelemetryState {
    if (!this.enabled) return createEmptyState();
    const locked = this.withLock(() => {
      const stRes = this.readStateFile();
      const ctrlRes = this.readControlFile(stRes);
      if (!ctrlRes.ok && !options?.allowRecoverOnCorrupt) {
        return this.readState();
      }
      const ctrl: ControlState = ctrlRes.ok
        ? {
            emergency_stopped: ctrlRes.control.emergency_stopped,
            emergency_reason: ctrlRes.control.emergency_reason,
            runtime_policy: {
              read_only: ctrlRes.control.runtime_policy.read_only,
              temp_allowed_apps: [...ctrlRes.control.runtime_policy.temp_allowed_apps],
            },
          }
        : createEmptyControl();
      mutator(ctrl);
      try {
        atomicWrite(this.controlPath, JSON.stringify(ctrl, null, 2));
        this.lastKnownControl = ctrl;
      } catch {
        return this.readState();
      }
      if (stRes.ok) {
        const state = stRes.state;
        state.emergency_stopped = ctrl.emergency_stopped;
        state.emergency_reason = ctrl.emergency_reason;
        state.runtime_policy = {
          read_only: ctrl.runtime_policy.read_only,
          temp_allowed_apps: [...ctrl.runtime_policy.temp_allowed_apps],
        };
        options?.eventMutator?.(state);
        state.version += 1;
        state.updated_at = new Date().toISOString();
        if (state.events.length > MAX_EVENTS) {
          state.events = state.events.slice(-MAX_EVENTS);
        }
        try {
          atomicWrite(this.statePath, JSON.stringify(state, null, 2));
          this.lastKnownState = state;
        } catch {
          // control.json already safely persisted
        }
        return state;
      }
      return this.readState();
    });
    return locked.acquired && locked.value ? locked.value : this.readState();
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
    });

    if (health.emergency_stopped && !this.isEmergencyStopRequested()) {
      this.setEmergencyStop(true, "Triggered by Esc / mouse takeover");
    }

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
    return this.updateControl(
      (ctrl) => {
        ctrl.emergency_stopped = stopped;
        ctrl.emergency_reason = stopped ? (reason ?? "Emergency stop active") : null;
      },
      {
        allowRecoverOnCorrupt: true,
        eventMutator: (s) => {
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
        },
      }
    );
  }

  public isEmergencyStopRequested(): boolean {
    if (!this.enabled) return false;
    const res = this.readControlFile();
    // Fail-closed: if control file cannot be read/parsed, halt rather than unlocking automation.
    if (!res.ok) return true;
    return res.control.emergency_stopped;
  }

  public isReadOnlyMode(): boolean {
    if (!this.enabled) return false;
    const res = this.readControlFile();
    if (!res.ok) return this.lastKnownControl?.runtime_policy.read_only ?? true;
    return res.control.runtime_policy.read_only;
  }

  public getTempAllowedApps(): string[] {
    if (!this.enabled) return [];
    const res = this.readControlFile();
    if (!res.ok) return this.lastKnownControl ? [...this.lastKnownControl.runtime_policy.temp_allowed_apps] : [];
    return [...res.control.runtime_policy.temp_allowed_apps];
  }

  public updateRuntimePolicy(patch: {
    read_only?: boolean;
    add_allowed_app?: string;
    remove_allowed_app?: string;
  }): TelemetryState {
    const notes: string[] = [];
    return this.updateControl(
      (ctrl) => {
        if (typeof patch.read_only === "boolean" && patch.read_only !== ctrl.runtime_policy.read_only) {
          ctrl.runtime_policy.read_only = patch.read_only;
          notes.push(patch.read_only ? "Read-Only Observe Mode ENABLED" : "Read-Only Observe Mode disabled");
        }
        if (typeof patch.add_allowed_app === "string") {
          const cleaned = patch.add_allowed_app.trim();
          if (cleaned && !ctrl.runtime_policy.temp_allowed_apps.some((a) => a.toLowerCase() === cleaned.toLowerCase())) {
            ctrl.runtime_policy.temp_allowed_apps.push(cleaned);
            notes.push(`Allowlisted app: ${cleaned}`);
          }
        }
        if (typeof patch.remove_allowed_app === "string") {
          const target = patch.remove_allowed_app.trim().toLowerCase();
          const before = ctrl.runtime_policy.temp_allowed_apps.length;
          ctrl.runtime_policy.temp_allowed_apps = ctrl.runtime_policy.temp_allowed_apps.filter(
            (a) => a.toLowerCase() !== target
          );
          if (ctrl.runtime_policy.temp_allowed_apps.length !== before) {
            notes.push(`Removed allowlisted app: ${patch.remove_allowed_app.trim()}`);
          }
        }
      },
      {
        allowRecoverOnCorrupt: patch.read_only === true,
        eventMutator: (s) => {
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
        },
      }
    );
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
    const updatedState = this.update((s) => {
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
        s.active = false;
        s.active_action = null;
      }
    });
    if (input.error_code === "emergency_stop") {
      return this.updateControl(
        (ctrl) => {
          ctrl.emergency_stopped = true;
          ctrl.emergency_reason = input.summary;
        },
        { allowRecoverOnCorrupt: true }
      );
    }
    return updatedState;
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
      const { written } = this.updateLocked(
        (s) => {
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
        },
        saveToHistory
          ? (updated) => {
              this.pruneOldFrameFiles(updated.frame_history);
            }
          : undefined
      );
      if (!written && saveToHistory) {
        // Leave the written frame file or remove only this newly created frame file; never prune history
        return null;
      }
      return frameMeta;
    } catch {
      return null;
    }
  }

  private pruneOldFrameFiles(kept: TelemetryFrameMeta[]): void {
    let entries: string[];
    try {
      if (!fs.existsSync(this.framesDir)) return;
      entries = fs.readdirSync(this.framesDir);
    } catch {
      // Fail-closed: never delete when directory inspection fails
      return;
    }
    const keepSet = new Set(kept.map((f) => `${f.id}.bin`));
    const now = Date.now();
    for (const name of entries) {
      // Only remove managed immutable frame files (never touch *.tmp.* or unrelated files)
      if (!MANAGED_FRAME_FILE_RE.test(name)) continue;
      if (keepSet.has(name)) continue;
      const fullPath = path.join(this.framesDir, name);
      try {
        const st = fs.lstatSync(fullPath);
        if (!st.isFile()) continue;
        // Grace period so a concurrent writer's just-created frame isn't deleted before state commit
        if (now - st.mtimeMs < FRAME_PRUNE_GRACE_MS) continue;
        fs.rmSync(fullPath, { force: true });
      } catch {
        // ignore individual removal errors
      }
    }
  }

  public clearHistory(): TelemetryState {
    if (!this.enabled) return createEmptyState();
    const locked = this.withLock(() => {
      try {
        fs.rmSync(this.framesDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      try {
        fs.rmSync(this.framePath, { force: true });
      } catch {
        // ignore
      }
      const stRes = this.readStateFile();
      const ctrlRes = this.readControlFile(stRes);
      const next = stRes.ok ? stRes.state : createEmptyState();
      next.events = [];
      next.latest_frame = null;
      next.frame_history = [];
      next.stats = {
        total_ops: 0,
        background_ops: 0,
        blocked_ops: 0,
        scripts_run: 0,
      };
      if (ctrlRes.ok) {
        next.emergency_stopped = ctrlRes.control.emergency_stopped;
        next.emergency_reason = ctrlRes.control.emergency_reason;
        next.runtime_policy = {
          read_only: ctrlRes.control.runtime_policy.read_only,
          temp_allowed_apps: [...ctrlRes.control.runtime_policy.temp_allowed_apps],
        };
      }
      next.version += 1;
      next.updated_at = new Date().toISOString();
      try {
        atomicWrite(this.statePath, JSON.stringify(next, null, 2));
        this.lastKnownState = next;
      } catch {
        // ignore
      }
      return next;
    });
    return locked.acquired && locked.value ? locked.value : this.readState();
  }
}
