# Antigravity Hands — Architecture

## 1. Design Goals

1. **First-class Antigravity integration across all surfaces**: One plugin bundle works identically in **Antigravity CLI (`agy`)**, **Antigravity Desktop App (2.0)**, and **Antigravity IDE** via the standard `~/.gemini/config/plugins/<name>/` and `.agents/plugins/<name>/` plugin contracts.
2. **Accessibility-first, vision-assisted**: Native OS accessibility trees (`AXUIElement`, `UIAutomation`, `AT-SPI2`) handle 80%+ of desktop tasks with deterministic element refs (`@e1`) and tiny token budgets. Silent window-scoped screenshots and native OS OCR (`Apple Vision`, `WinRT OCR`) provide seamless fallback for canvas/Electron/custom-drawn apps.
3. **Human-friendly coexistence**: Prefer background actions when supported; when foreground input is required, show a screenshot-invisible window glow HUD, allow instant **`Esc` emergency stop** or mouse-takeover yield, and restore focus, cursor, and clipboard afterward.
4. **Zero-friction cross-platform packaging**: A zero-dependency TypeScript/Node 22+ core communicates over NDJSON stdio with a single compiled native binary per OS (`macos`, `windows`, `linux`).

## 2. Layered System Architecture

### Layer 1: Antigravity Plugin Layer (`plugin/`)
- `plugin.json`: Declares plugin identity, logo, description, and starter prompts.
- `mcp_config.json`: Template launches `npx -y antigravity-hands mcp`; `antigravity-hands install` writes an absolute pointer to `<pluginDir>/runtime/dist/cli.js mcp`.
- `sidecars/hands_console/sidecar.json`: Registers the Antigravity Desktop App Aux Pane Sidecar (`npx -y antigravity-hands sidecar` in the repo template; rewritten to `<pluginDir>/runtime/dist/cli.js sidecar` on install).
- `hooks.json`: Registers the `Stop` lifecycle hook pointing to `antigravity-hands hook stop` (shell-escaped on install). When a user cancels a turn or an agent exits mid-flow, the hook sends `SIGUSR1` to verified driver PIDs registered in `~/.gemini/antigravity-hands/run/` (`0700`) so overlays hide and modifier keys are released immediately.
- `rules/AGENTS.md`: Always-on safety guardrails injected while the plugin is enabled.
- `skills/computer-use/SKILL.md`: Progressive-disclosure workflow instructing Gemini on the `Observe → Batch Act → Verify` loop, CJK handling, and fallback hierarchy.

### Layer 2: Cross-Platform TypeScript Core (`src/`)
- **MCP Server (`src/mcp/`)**: Exposes 13 high-cohesion tools over MCP JSON-RPC 2.0 stdio (`initialize`, `notifications/initialized`, `notifications/cancelled`, `tools/list`, `tools/call`, `ping`). Supports both newline-delimited JSON and `Content-Length` framing with bounded header/buffer limits (16 KB / 32 MB), strict JSON object validation, and blocked-app title redaction.
- **SnapshotStore (`src/engine/snapshot.ts`)**: Maintains up to 24 recent snapshots keyed by `snapshot_id` with explicit `modality` (`"ax" | "ocr" | "both" | "marks"`). Resolves `@eN` / `@mN` refs across the newest unexpired complementary-modality snapshot of the same window (without resurrecting superseded same-modality or foreign-window refs) and enforces `stale_snapshot` protection.
- **BatchEngine (`src/engine/batch.ts`)**: Executes ordered action plans (`focus_app`, `click`, `type_text`, `hotkey`, `key`, `scroll`, `drag`, `wait`, `wait_for`, `observe`, `ax_snapshot`, `ocr`, `screenshot`) with framework-aware 3-tier macOS routing, exact/bilingual app equivalence, same-PID-safe `focus_mismatch` verification, and pre+post `SafetyPolicyEngine` enforcement.
- **HandsScriptRunner (`src/engine/script.ts`)**: Runs Codex-style async JS workflows inside a `node:vm` context with persistent `state`, FIFO serial queue, `max_ops` limit, `AbortController`-backed timeout cancellation, target inheritance, and cycle-safe output sanitization.
- **SafetyPolicyEngine (`src/safety/policy.ts`)**:
  - Blocks reads/writes on secure password elements (`isSecure: true`, `AXSecureTextField`, `PasswordBox`, `password text`).
  - Blocks sensitive apps by default (including versioned prefixes such as `1Password 7` and common credential-manager bundle IDs) unless overridden via `~/.gemini/config/antigravity-hands.json`.
  - Guards destructive button/menu/pressable labels (English & Chinese, including underscore-delimited tokens like `delete_all`) unless the caller explicitly passes `allow_destructive: true`.
  - Combines static config with live runtime policy (`Read-Only Observe Mode` and `App Scope Lock`) across both MCP tools and Sidecar endpoints.
- **HandsSidecarServer & TelemetryStore (`src/sidecar/`)**:
  - Zero-dependency loopback-only (`127.0.0.1`) HTTP/SSE console serving `ui.html` and adaptive live viewport preview (with lock-screen/off-console detection, ScreenCaptureKit circuit-breaker backoff, and parent-PID orphan self-exit).
  - Enforces fail-closed constant-time bearer token auth on all `/api/*` routes (auto-generating a 24-byte `base64url` token if unset), `Host`/`Origin` validation (no wildcard CORS), `Content-Type: application/json` on `POST`, and `SafetyPolicyEngine` on `/api/live`, `/api/capture`, and `/api/focus`.
  - Persists telemetry under `~/.gemini/antigravity-hands/` (`0700` dir, `0600` files) using split `control.json` (emergency stop & runtime policy) and `state.json` (12-frame history & KPIs), guarded by a cross-process `.state.lock` lockfile and fail-closed reads (corrupt `state.json` aborts frame pruning; corrupt `control.json` fails closed to stopped/read-only).
- **AuditLogger (`src/diagnostics/audit.ts`)**: Writes privacy-safe local JSONL logs (`audit-YYYY-MM-DD.jsonl`, 7-day DST-safe retention relative to wall-clock time) detecting 8 anomaly classes (`hard_error`, `capture_degraded`, `ax_fallback_ocr`, `script_arg_coerced`, `driver_resource_warn`, `driver_exit`, `focus_mismatch`, `emergency_stop`), surfaced via `hands_status`, `antigravity-hands report`, `doctor --report`, and `/api/diagnostics`.
- **DriverClient (`src/driver/client.ts`)**: Spawns and supervises the persistent OS-specific driver binary over NDJSON stdio with per-process isolated handlers (`WeakSet`/`WeakMap`), `EPIPE` guards, exit cleanup hooks, and on macOS APFS `COPYFILE_FICLONE` per-instance clones under `~/.gemini/antigravity-hands/run/bin/` (`0700`) so MCP and Sidecar never collide on `replayd` XPC sessions.

### Layer 3: Native Platform Drivers (`drivers/`)
Each OS driver is a standalone native executable speaking [DRIVER_PROTOCOL.md](./DRIVER_PROTOCOL.md):
- **macOS (`drivers/macos`, Swift 5.10+)**:
  - Batched `AXUIElement` tree walker with depth/node/visited/deadline pruning, hidden/0×0 filtering, strict `window_id` action routing, and secure-field redaction.
  - Zero-focus background `AXPress` / `AXSetValue` and window-routed `CGEventPostToPid` before falling back to foreground `CGEvent` (`privateState` source, no modifier bleed).
  - Silent in-memory GPU-scaled window capture via `ScreenCaptureKit` (monotonic exponential-backoff circuit breaker, in-flight gate, lock-screen detection) + timeout-guarded `screencapture` fallback + `ImageIO` encoding + native Apple `Vision` OCR (`zh-Hans`, `zh-Hant`, `en-US`).
  - Lossless CJK/Unicode typing via `CGEventPostToPid` or `changeCount`-guarded transient `NSPasteboard` save → set → `Cmd+V` → restore.
  - AppKit borderless transparent HUD (`NSWindow` with `ignoresMouseEvents = true`, `sharingType = .none`), on-demand global `Esc` monitor (ignoring synthetic events) & foreground mouse-movement yield detector, and `SIGUSR1` handler registered before writing `~/.gemini/antigravity-hands/run/antigravity-hands-driver-<pid>.pid`.
- **Windows (`drivers/windows`, C# .NET 8 self-contained compressed single-file)**:
  - `UIAutomationClient` walker (depth/node/visited caps, finite bounds) + `InvokePattern` / `ValuePattern` (`PerMonitorV2` DPI awareness, `IncludeNativeLibrariesForSelfExtract=true`).
  - Background `PrintWindow` / GDI+ window capture (or primary screen when no target is passed) + WinRT `Windows.Media.Ocr`.
  - Win32 `SendInput` + sequence-number-guarded lossless clipboard paste + L/R modifier release.
  - Layered click-through glow HUD (`WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST`) hidden from capture via `SetWindowDisplayAffinity(..., WDA_EXCLUDEFROMCAPTURE)` + on-demand `WH_KEYBOARD_LL` `Esc` hook (ignores `LLKHF_INJECTED` and dispatches release/hide asynchronously).
- **Linux (`drivers/linux`, Rust)**:
  - Unified NDJSON server supporting Wayland (`hyprctl`/`swaymsg` integer-ID focus, `grim` cropped capture, `wtype`/`ydotool`, `wl-copy`/`wl-paste`) and X11 (`wmctrl`/`xdotool`/`xclip`/`import`/`scrot`) with cached `PATH` lookup, non-blocking `stderr(Stdio::null())` clipboard pipes, optional Python AT-SPI2 snapshot bridge (coordinate click; `ax_action` not yet implemented), `tesseract` OCR, and `SIGUSR1`/`SIGTERM`/`SIGINT` handlers paired with private `0700` PID files.

## 3. Data Flow for a Typical Task

1. User triggers `/computer-use` in `agy`, Antigravity App, or IDE.
2. Agent calls `hands_script` (preferred for multi-step flows) or `hands_list_windows` → identifies target `window_id` / `app`.
3. `hands_observe` extracts pruned `@e1..@eN` elements + automatic OCR `@m1..@mN` when sparse; custom canvases can additionally call `hands_screenshot(annotate: true)`.
4. Core validates safety policies (pre- and post-call) and snapshot freshness, updates HUD via driver, executes steps (preferring zero-focus background delivery on macOS, falling back to `focus_mismatch`-guarded foreground ops), streams telemetry to `Hands Live Console`, appends privacy-safe JSONL audit records, hides HUD, restores focus/cursor if requested, and returns compact output.
5. If user presses `Esc`, clicks Stop in Live Console, or cancels the Antigravity turn, the driver sets `emergency_stopped = true`, releases modifier keys, hides HUD, and returns `emergency_stop`.
