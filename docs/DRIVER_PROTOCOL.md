# Antigravity Hands — Native Driver Protocol (v1.0)

Every platform driver (`antigravity-hands-driver-macos`, `antigravity-hands-driver-windows.exe`, `antigravity-hands-driver-linux`) is a long-lived child process launched by the TypeScript Core.

## Transport

- **Framing**: Newline-delimited JSON (**NDJSON**) over `stdin` (requests) and `stdout` (responses).
- **Logging**: Diagnostic logs MUST go exclusively to `stderr`. `stdout` is strictly reserved for protocol JSON lines.
- **Encoding**: UTF-8, single JSON object per line (`\n`-terminated).

## Message Envelope

### Request (Core → Driver)
```json
{
  "id": "req-1",
  "method": "ax_snapshot",
  "params": {
    "app": "Notes",
    "max_depth": 20,
    "max_nodes": 250
  }
}
```

### Success Response (Driver → Core)
```json
{
  "id": "req-1",
  "ok": true,
  "result": { ... }
}
```

### Error Response (Driver → Core)
```json
{
  "id": "req-1",
  "ok": false,
  "error": {
    "code": "permission_denied",
    "message": "Accessibility permission is required on macOS.",
    "retryable": false,
    "details": {}
  }
}
```

### Standard Error Codes
- `permission_denied` — Missing OS Accessibility or Screen Recording permission.
- `emergency_stop` — User pressed `Esc`, triggered Stop, or took over the mouse; automation halted.
- `policy_blocked` — Blocked by static safety config, Read-Only Observe Mode, App Scope Lock, or destructive-action gate.
- `window_not_found` — Requested app or `window_id` does not exist.
- `window_not_visible` — Window is minimized, off-screen, or yielded a blank/black frame.
- `element_not_found` — Element path/ref/coordinates could not be resolved.
- `stale_snapshot` — Target window/element changed since snapshot was taken.
- `focus_mismatch` — Target window/app failed frontmost verification prior to foreground input.
- `secure_field_refused` — Target element is a password/secure field.
- `capture_error` — Screenshot or OCR capture failed (including locked display / off-console session).
- `timeout` — Driver RPC or capture call timed out.
- `unsupported` — Method or mode is unavailable on this OS/display server.
- `internal_error` — Unexpected driver failure or invalid required parameters.

### Out-of-Band PID Registration & `SIGUSR1` (POSIX)
POSIX drivers (`macos`, `linux`) MUST install `SIGUSR1` (emergency stop + release modifiers) and `SIGTERM`/`SIGINT` handlers and ignore `SIGPIPE` **before** writing `<run_dir>/antigravity-hands-driver-<pid>.pid` (mode `0600`), where `<run_dir>` defaults to `~/.gemini/antigravity-hands/run` (mode `0700`, overridable via `ANTIGRAVITY_HANDS_RUN_DIR`). Stale PID files whose process returns `ESRCH` are swept on startup.

## Required Methods

### 1. `health`
Returns driver version, OS info, capabilities, permission status, and emergency-stop flag.
- **Response `result`**:
  ```json
  {
    "driver": "macos-swift",
    "version": "0.9.0",
    "os": "darwin",
    "arch": "arm64",
    "os_version": "15.8.2",
    "permissions": {
      "accessibility": true,
      "screen_recording": true
    },
    "capabilities": ["ax_tree", "background_ax", "background_pid_input", "background_window_input", "window_screenshot", "som_annotate", "vision_ocr", "native_repeat", "hud_glow", "esc_abort", "sigusr1_stop", "lossless_clipboard"],
    "emergency_stopped": false,
    "rss_mb": 21.4
  }
  ```

### 2. `reset_stop`
Clears any latched `emergency_stopped` state at the start of a new user-approved task.

### 3. `list_windows`
Lists open, visible desktop windows.
- **Params**: `{ "app"?: string, "include_minimized"?: boolean }`
- **Result**: `{ "windows": WindowInfo[], "frontmost_app"?: string }`

### 4. `ax_snapshot`
Extracts a pruned, interactive-first accessibility tree for a window or application without stealing focus.
- **Params**: `{ "app"?: string, "window_id"?: number, "max_depth"?: number, "max_nodes"?: number, "include_menubar"?: boolean }`
- **Result**:
  ```json
  {
    "app": "Notes",
    "pid": 1234,
    "window_id": 567,
    "window_title": "Notes",
    "window_bounds": { "x": 100, "y": 80, "width": 900, "height": 640 },
    "nodes": [
      {
        "ref": "@e1",
        "role": "AXButton",
        "label": "New Note",
        "value": null,
        "enabled": true,
        "focused": false,
        "is_secure": false,
        "bounds": { "x": 240, "y": 112, "width": 32, "height": 24 },
        "actions": ["AXPress"],
        "path": [0, 2, 1]
      }
    ],
    "truncated": false
  }
  ```
- **Security invariant**: Drivers MUST redact `value` (`null`) and set `is_secure: true` for password/secure fields before returning.

### 5. `screenshot`
Captures a single window (preferred, background-safe) or primary display (when neither `app` nor `window_id` is supplied) as PNG/JPEG base64, scaled to `max_width` (default `1024`). When `app` or `window_id` is explicitly supplied and not found, drivers MUST return `window_not_found` rather than silently capturing the full screen. Optionally overlays **Set-of-Marks (SoM)** numbered badges (`#1`, `#2`, …) when `annotate: true` (returning `marks: []` even if 0 items are detected so callers supersede stale `@m*` snapshots).
- **Params**: `{ "app"?: string, "window_id"?: number, "max_width"?: number, "format"?: "png" | "jpeg", "annotate"?: boolean, "languages"?: string[] }`
- **Result**: `{ "mime_type": "image/jpeg" | "image/png", "data_base64": "...", "width": 1024, "height": 640, "logical_bounds": { "x": 0, "y": 0, "width": 1280, "height": 800 }, "scale_x": 0.8, "scale_y": 0.8, "app"?: "Notes", "window_id"?: 567, "sck_circuit_open"?: boolean, "marks"?: [{ "ref": "@m1", "index": 1, "source": "ax" | "ocr", "role": "AXButton", "label": "New Note", "bounds": { ... }, "center": { "x": 240, "y": 112 } }] }`

### 6. `ocr`
Runs native OS OCR on a window or display and returns recognized text blocks with clickable logical coordinates (offset by window origin).
- **Params**: `{ "app"?: string, "window_id"?: number, "languages"?: string[] }`
- **Result**: `{ "app"?: string, "window_id"?: number, "sck_circuit_open"?: boolean, "lines": [{ "text": "Send", "confidence": 0.99, "bounds": { "x": 500, "y": 600, "width": 44, "height": 20 }, "center": { "x": 522, "y": 610 } }] }`

### 7. `ax_action`
Performs a background-safe native accessibility action on an element identified by `(pid, window_id, path)`. When `window_id` is supplied, drivers MUST match that exact window (never fall back to an unrelated window).
- **Params**: `{ "pid": number, "window_id"?: number, "path": number[], "action": "press" | "invoke" | "set_value" | "focus", "value"?: string }`
- **Result**: `{ "ok": true, "detail": "ax_press" }`

### 8. `click`
Performs a mouse click (`left` / `right`, `click_count`: 1 or 2) at logical screen coordinates `(x, y)`. When `background: true` is passed on supported drivers (`background_pid_input` / `background_window_input`), delivers directly to the target window/PID without moving the hardware cursor (`0 px`) or stealing focus.
- **Params**: `{ "x": number, "y": number, "button"?: "left" | "right", "click_count"?: number, "restore_cursor"?: boolean, "background"?: boolean, "pid"?: number, "app"?: string, "window_id"?: number }`

### 9. `move_mouse` / `drag` / `scroll`
- `move_mouse`: `{ "x": number, "y": number }`
- `drag`: `{ "x1": number, "y1": number, "x2": number, "y2": number, "duration_ms"?: number, "background"?: boolean, "pid"?: number, "app"?: string, "window_id"?: number }`
- `scroll`: `{ "x": number, "y": number, "delta_x"?: number, "delta_y": number, "repeat"?: number, "delay_ms"?: number, "background"?: boolean, "pid"?: number, "app"?: string, "window_id"?: number }`

### 10. `type_text`
Enters UTF-8 text reliably (background Unicode `postToPid` when `background: true` and `method != "clipboard"`, or lossless clipboard save → write → paste → restore in foreground).
- **Params**: `{ "text": string, "method"?: "auto" | "clipboard" | "keystrokes", "clear_first"?: boolean, "background"?: boolean, "pid"?: number, "app"?: string, "window_id"?: number }`

### 11. `press_key` / `hotkey`
- `press_key`: `{ "key": string, "modifiers"?: string[], "repeat"?: number, "delay_ms"?: number, "background"?: boolean, "pid"?: number, "app"?: string, "window_id"?: number }`
- `hotkey`: `{ "keys": string[], "repeat"?: number, "delay_ms"?: number, "background"?: boolean, "pid"?: number, "app"?: string, "window_id"?: number }` (e.g., `["cmd", "k"]`, `["ctrl", "shift", "p"]`)

### 12. `focus_app` / `capture_focus_state` / `restore_focus_state`
- `focus_app`: `{ "app"?: string, "pid"?: number, "window_id"?: number, "launch"?: boolean }` (when `window_id` is specified, raises ONLY that window without un-minimizing unrelated windows). Result includes `ok`, `app`, `pid`, `window_id`, `bounds`, `is_frontmost?`, `unminimized?`, `relaunched?`.
- `capture_focus_state`: Returns `{ "pid"?: number, "app"?: string, "window_id"?: number, "cursor"?: { "x": number, "y": number } }`
- `restore_focus_state`: `{ "pid"?: number, "app"?: string, "window_id"?: number, "cursor"?: { "x": number, "y": number } }` — restores previously captured frontmost window/app and/or cursor coordinates.

### 13. `hud_show` / `hud_hide` / `release_keys`
- `hud_show`: `{ "bounds"?: Rect, "status": string, "state"?: "working" | "waiting" | "stopped", "allow_mouse_yield"?: boolean }` — Displays screenshot-invisible window glow and floating status pill; set `allow_mouse_yield: false` during pure background zero-focus steps so human foreground mouse movement does not trigger false emergency stops while `Esc` remains armed.
- `hud_hide`: Hides HUD overlay immediately.
- `release_keys`: Explicitly emits key-up events for all modifier keys (`cmd`, `ctrl`, `alt`, `shift`) and hides HUD (called by Antigravity `Stop` hook).
