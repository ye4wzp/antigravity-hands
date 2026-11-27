# Antigravity Hands — Architecture

## 1. Design Goals

1. **First-class Antigravity integration across all surfaces**: One plugin bundle works identically in **Antigravity CLI (`agy`)**, **Antigravity Desktop App (2.0)**, and **Antigravity IDE** via the standard `~/.gemini/config/plugins/<name>/` and `.agents/plugins/<name>/` plugin contracts.
2. **Accessibility-first, vision-assisted**: Native OS accessibility trees (`AXUIElement`, `UIAutomation`, `AT-SPI2`) handle 80%+ of desktop tasks with deterministic element refs (`@e1`) and tiny token budgets. Silent window-scoped screenshots and native OS OCR (`Apple Vision`, `WinRT OCR`) provide seamless fallback for canvas/Electron/custom-drawn apps.
3. **Human-friendly coexistence**: Prefer background actions when supported; when foreground input is required, show a screenshot-invisible window glow HUD, allow instant **`Esc` emergency stop** or mouse-takeover yield, and restore focus, cursor, and clipboard afterward.
4. **Zero-friction cross-platform packaging**: A zero-dependency TypeScript/Node 22+ core communicates over NDJSON stdio with a single compiled native binary per OS (`macos`, `windows`, `linux`).

## 2. Layered System Architecture

### Layer 1: Antigravity Plugin Layer (`plugin/`)
- `plugin.json`: Declares plugin identity, logo, description, and starter prompts.
- `mcp_config.json`: Launches `node <core>/dist/cli.js mcp` over stdio.
- `hooks.json`: Registers `Stop` and `PostToolUse` lifecycle hooks pointing to `node <core>/dist/cli.js hook <event>`. If a user cancels a turn or an agent crashes mid-flow, the `Stop` hook sends an out-of-band `cleanup` / `hud_hide` / `release_keys` signal so overlays never linger and modifier keys never stay stuck.
- `rules/AGENTS.md`: Always-on safety guardrails injected while the plugin is enabled.
- `skills/computer-use/SKILL.md`: Progressive-disclosure workflow instructing Gemini on the `Observe → Batch Act → Verify` loop, CJK handling, and fallback hierarchy.

### Layer 2: Cross-Platform TypeScript Core (`src/`)
- **MCP Server (`src/mcp/`)**: Implements MCP JSON-RPC 2.0 over stdio (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`, `ping`). Supports both newline-delimited JSON and `Content-Length` framing on input.
- **SnapshotStore (`src/engine/snapshot.ts`)**: Maintains recent `ax_snapshot` states keyed by `snapshot_id`. Resolves `@e1` refs and semantic selectors (`{app, label, role}`) and validates target window/revision freshness before dispatching clicks (`stale_snapshot` protection).
- **BatchEngine (`src/engine/batch.ts`)**: Executes ordered action plans (`focus_app`, `click`, `type_text`, `hotkey`, `wait`, `wait_for`, `ax_snapshot`, `ocr`, `screenshot`) in a single MCP round-trip. Records per-step timings (`ms`), supports `restore_focus` / `restore_cursor`, and aborts cleanly on policy refusal, stale snapshot, or emergency stop.
- **SafetyPolicyEngine (`src/safety/policy.ts`)**:
  - Blocks reads/writes on secure password elements (`isSecure: true`, `AXSecureTextField`, `IsPassword`).
  - Blocks sensitive apps by default (e.g. `1Password`, `Keychain Access`, `Bitwarden`, `KeePassXC`) unless user overrides via `~/.gemini/config/antigravity-hands.json`.
  - Guards destructive button/menu labels (`Send`, `Delete`, `Empty Trash`, `Pay`, `Purchase`, `发送`, `删除`, `支付`, `付款`, `清空废纸篓`) unless the caller explicitly passes `allow_destructive: true` after user confirmation.
- **DriverClient (`src/driver/client.ts`)**: Spawns and supervises the persistent OS-specific driver binary over NDJSON stdio, handling request correlation (`id`), timeouts, crash recovery, and clean shutdown.

### Layer 3: Native Platform Drivers (`drivers/`)
Each OS driver is a standalone native executable speaking [DRIVER_PROTOCOL.md](./DRIVER_PROTOCOL.md):
- **macOS (`drivers/macos`, Swift 5.10+)**:
  - `AXUIElement` tree walker with depth/node pruning, hidden/0×0 filtering, and secure-field redaction.
  - Background `AXPress` / `AXSetValue` execution before falling back to `CGEvent`.
  - Silent window capture via `screencapture -l <wid> -x -o` + CoreGraphics scaling + native Apple `Vision` OCR (`zh-Hans`, `zh-Hant`, `en-US`).
  - Lossless CJK/Unicode typing via `NSPasteboard` save → set → `Cmd+V` → restore.
  - AppKit borderless transparent HUD (`NSWindow` with `ignoresMouseEvents = true`, `sharingType = .none`) + global `Esc` monitor & user mouse-movement yield detector.
- **Windows (`drivers/windows`, C# .NET 8 NativeAOT)**:
  - `UIAutomationClient` (`IUIAutomation`) walker + `InvokePattern` / `ValuePattern`.
  - Background `PrintWindow` / GDI+ window capture + WinRT `Windows.Media.Ocr`.
  - Win32 `SendInput` + lossless clipboard Unicode paste + modifier release.
  - Layered click-through glow HUD (`WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST`) hidden from capture via `SetWindowDisplayAffinity(..., WDA_EXCLUDEFROMCAPTURE)` + low-level `WH_KEYBOARD_LL` `Esc` emergency stop hook.
- **Linux (`drivers/linux`, Rust)**:
  - Unified NDJSON server adapting X11/XWayland (`xdotool`/`XTEST`, `xprop`/`wmctrl`, `xclip`/`wl-copy`, `import`/`grim`) and AT-SPI2 accessibility providers.

## 3. Data Flow for a Typical Task

1. User triggers `/computer-use` in `agy`, Antigravity App, or IDE.
2. Agent calls `hands_list_windows` → identifies target `window_id` / `app`.
3. Agent calls `hands_ax_snapshot(app)` → receives pruned `@e1..@eN` elements + `snapshot_id`.
   - If the app has sparse/empty AX nodes (e.g., custom canvas), agent falls back to `hands_ocr(app)` or `hands_screenshot(app)`.
4. Agent calls `hands_batch(steps, restore_focus: true)` → Core validates safety policies and snapshot freshness, updates HUD via driver, executes steps sequentially with `wait_for` postconditions, hides HUD, restores focus/cursor if requested, and returns compact step telemetry + final state.
5. If user presses `Esc` or cancels the Antigravity turn, the driver immediately sets `aborted = true`, releases modifier keys, hides HUD, and returns `emergency_stop`.
