export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface WindowInfo {
  window_id: number;
  pid: number;
  app: string;
  title: string;
  bounds: Rect;
  is_frontmost: boolean;
  is_minimized: boolean;
}

export interface ListWindowsResult {
  windows: WindowInfo[];
  frontmost_app?: string;
}

export interface FocusAppResult {
  ok: boolean;
  app?: string;
  pid?: number;
  window_id?: number;
  title?: string;
  bounds?: Rect;
  unminimized?: boolean;
  relaunched?: boolean;
  is_frontmost?: boolean;
  detail?: string;
}

export interface AxNode {
  ref: string;
  role: string;
  label: string;
  value?: string | null;
  enabled: boolean;
  focused: boolean;
  is_secure: boolean;
  bounds: Rect;
  actions: string[];
  path: number[];
}

export interface AxSnapshotResult {
  app: string;
  pid: number;
  window_id?: number;
  window_title: string;
  window_bounds?: Rect;
  nodes: AxNode[];
  truncated: boolean;
}

export type SnapshotModality = "ax" | "ocr" | "both" | "marks";

export interface StoredSnapshot extends AxSnapshotResult {
  snapshot_id: string;
  captured_at: number;
  modality?: SnapshotModality;
}

export interface AnnotatedMark {
  ref: string;
  index: number;
  source: "ax" | "ocr";
  role: string;
  label: string;
  bounds: Rect;
  center: Point;
}

export interface ScreenshotResult {
  mime_type: "image/png" | "image/jpeg";
  data_base64: string;
  width: number;
  height: number;
  logical_bounds: Rect;
  scale_x: number;
  scale_y: number;
  app?: string;
  window_id?: number;
  marks?: AnnotatedMark[];
  capture_backend?: string;
  sck_timed_out?: boolean;
  sck_circuit_open?: boolean;
}

export interface OcrLine {
  text: string;
  confidence: number;
  bounds: Rect;
  center: Point;
}

export interface OcrResult {
  app?: string;
  window_id?: number;
  lines: OcrLine[];
  capture_backend?: string;
  sck_timed_out?: boolean;
  sck_circuit_open?: boolean;
}

export type ObserveMode = "auto" | "ax" | "ocr" | "both";

export interface ObserveResult {
  snapshot_id: string;
  strategy: "ax" | "ax+ocr" | "ocr";
  app: string;
  window_id?: number;
  window_title: string;
  window_bounds?: Rect;
  ax_count: number;
  ocr_count: number;
  nodes: AxNode[];
  compact: string;
}

export interface FocusState {
  pid?: number;
  app?: string;
  window_id?: number;
  cursor?: Point;
}

export interface DriverPermissions {
  accessibility: boolean;
  screen_recording: boolean;
}

export interface DriverHealth {
  driver: string;
  version: string;
  os: string;
  arch: string;
  os_version: string;
  permissions: DriverPermissions;
  capabilities: string[];
  emergency_stopped: boolean;
  rss_mb?: number;
  sck_circuit_open?: boolean;
}

export type DriverErrorCode =
  | "permission_denied"
  | "emergency_stop"
  | "window_not_found"
  | "window_not_visible"
  | "focus_mismatch"
  | "element_not_found"
  | "stale_snapshot"
  | "secure_field_refused"
  | "policy_blocked"
  | "unsupported"
  | "timeout"
  | "driver_unavailable"
  | "internal_error";

export interface DriverErrorPayload {
  code: DriverErrorCode | string;
  message: string;
  retryable?: boolean;
  details?: Record<string, unknown>;
}

export class HandsError extends Error {
  public readonly code: DriverErrorCode | string;
  public readonly retryable: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(payload: DriverErrorPayload) {
    super(payload.message);
    this.name = "HandsError";
    this.code = payload.code;
    this.retryable = payload.retryable ?? false;
    this.details = payload.details;
  }

  toJSON(): DriverErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      details: this.details,
    };
  }
}

export interface DriverRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface DriverSuccessResponse {
  id: string;
  ok: true;
  result: unknown;
}

export interface DriverFailureResponse {
  id: string;
  ok: false;
  error: DriverErrorPayload;
}

export type DriverResponse = DriverSuccessResponse | DriverFailureResponse;

export interface IDriverClient {
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T>;
  close(): Promise<void>;
}

export interface SemanticSelector {
  app?: string;
  window_id?: number;
  label?: string;
  role?: string;
  value?: string;
}

export interface SafetyConfig {
  blockedApps: string[];
  allowedApps: string[];
  destructiveKeywords: string[];
  blockSecureFields: boolean;
  allowDestructiveByDefault: boolean;
}

export interface SafetyVerdict {
  allowed: boolean;
  code?: DriverErrorCode;
  reason?: string;
}

export type BatchStep =
  | {
      action: "focus_app";
      app?: string;
      pid?: number;
      window_id?: number;
      launch?: boolean;
    }
  | {
      action: "click" | "double_click" | "right_click";
      ref?: string;
      snapshot_id?: string;
      app?: string;
      pid?: number;
      window_id?: number;
      label?: string;
      role?: string;
      ocr_text?: string;
      x?: number;
      y?: number;
      button?: "left" | "right";
      click_count?: number;
      prefer_background?: boolean;
      allow_destructive?: boolean;
    }
  | {
      action: "type_text";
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
    }
  | {
      action: "press_key" | "key";
      app?: string;
      pid?: number;
      window_id?: number;
      key?: string;
      keys?: string[];
      modifiers?: string[];
      repeat?: number;
      delay_ms?: number;
      prefer_background?: boolean;
    }
  | {
      action: "hotkey";
      app?: string;
      pid?: number;
      window_id?: number;
      keys: string[];
      repeat?: number;
      delay_ms?: number;
      prefer_background?: boolean;
    }
  | {
      action: "scroll";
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
    }
  | {
      action: "drag";
      app?: string;
      pid?: number;
      window_id?: number;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      duration_ms?: number;
      prefer_background?: boolean;
    }
  | {
      action: "wait";
      ms: number;
    }
  | {
      action: "wait_for";
      app?: string;
      window_id?: number;
      label?: string;
      role?: string;
      ocr_text?: string;
      timeout_ms?: number;
      poll_ms?: number;
    }
  | {
      action: "observe";
      app?: string;
      window_id?: number;
      mode?: ObserveMode;
      include_ocr?: boolean;
      min_ax_nodes?: number;
      languages?: string[];
    }
  | {
      action: "ax_snapshot";
      app?: string;
      window_id?: number;
      max_depth?: number;
      max_nodes?: number;
    }
  | {
      action: "ocr";
      app?: string;
      window_id?: number;
      languages?: string[];
    };

export interface BatchStepReport {
  index: number;
  action: string;
  ok: boolean;
  duration_ms: number;
  summary?: string;
  data?: unknown;
  error?: DriverErrorPayload;
}

export interface BatchResult {
  ok: boolean;
  completed_steps: number;
  total_steps: number;
  total_duration_ms: number;
  aborted_reason?: string;
  steps: BatchStepReport[];
  final_snapshot_id?: string;
  final_observe?: ObserveResult;
}
