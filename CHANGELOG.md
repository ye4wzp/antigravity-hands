# Changelog

All notable changes to **Antigravity Hands** are documented here.

## [Unreleased]
- **macOS `replayd` Session Isolation & ScreenCaptureKit Circuit Breaker (`src/driver/client.ts`, `CaptureAndOCR.swift`, `main.swift`)**: Cloned per-instance driver binaries via APFS `COPYFILE_FICLONE` so MCP and Sidecar never collide on `replayd` XPC sessions, bounded ScreenCaptureKit capture retries with an automatic cooldown circuit breaker + `screencapture` fallback, and eliminated idle memory growth.
- **Runtime Audit Logger & 5-Class Anomaly Detection (`src/diagnostics/audit.ts`, `src/cli.ts`, `src/mcp/server.ts`, `src/sidecar/*`)**: Added privacy-safe JSONL operational audit logs (7-day fail-closed retention) detecting `capture_degraded`, `capture_error`, `script_arg_coerced`, `focus_mismatch`, and `driver_exit`, surfaced in `hands_status`, `antigravity-hands report`, `doctor --report`, Sidecar `/api/diagnostics`, and the Live Console `Issues` tab.
- **Hardened `hands_script` Ergonomics & Safety (`src/engine/script.ts`, `src/engine/matcher.ts`)**: Added full positional/object overload support without silent no-ops, `ObserveItem.name` & `ObserveItem.snapshot_id` (non-enumerable, zero JSON bloat), direct `hands.click(item)` / `hands.type(text, item)` / reversed `hands.type(ref|item, text)` tolerance, synthetic `Esc` self-trigger filtering (`HUDAndSafety.swift`), and multi-process same-name app focus verification (`src/engine/batch.ts`, `Windows.swift`).
- **Cross-`observe` Snapshot Ref Resolution (`src/engine/snapshot.ts`)**: Allowed `@eN` / `@mN` lookups without an explicit `snapshot_id` to resolve against the newest unexpired complementary-modality snapshot of the same window (e.g., `observe({ mode: "ax" })` followed by `observe({ mode: "ocr" })`), without resurrecting superseded same-modality or foreign-window refs.
- **High-Threshold Fuzzy OCR Fallback (`src/engine/matcher.ts`, `src/engine/batch.ts`)**: Added bounded Sellers' substring edit-distance fallback for single-character Vision OCR typos on phrases length ≥ 5 (`similarity >= 0.80`), strictly ranked below exact/substring matches, guarded against short buttons, distinct digits (`Step 1` vs `Step 2`), and trailing option letters (`Option A` vs `Option B`), while enforcing destructive-action policy checks on both query and matched text.
- **Sidecar Live Stream Stale-Window Recovery (`src/sidecar/server.ts`)**: Matched `HandsError` codes (`window_not_found`, `window_not_visible`) and `"No window found with window_id=..."` messages so closing a watched window seamlessly falls back to app-level or frontmost capture without logging spurious `capture_error` warnings.

## [0.8.1] - 2026-11-29
- **Fixed Background `clear_first: true` Without Focus Steal (`Input.swift`)**: Replaced menu-bar `Cmd+A` (which was ignored by background Chromium and caused TextEdit to self-activate via `mainMenu`) with responder document-navigation commands (`Cmd+Up` → `Cmd+Shift+Down` → `Backspace`). Now clears both single-line `<input>` and multi-line `<textarea>` cleanly in background Chrome & Cocoa apps with `0` focus steals.
- **Framework-Aware Smart Background Routing (`src/engine/batch.ts`)**: Stress-testing revealed that Qt (`WPS Office`, `WeChat`, `DingTalk`, `QQ`) and WebKit (`Safari`) support Tier-1 background `AXPress` reliably (`uiChanged=true, frontmost_unchanged=true`), while dropping inactive `CGEvent.postToPid` mouse/scroll/typing events. `HandsEngine` now allows Tier-1 `AXPress` on Safari & Qt apps and automatically routes their coordinate/OCR clicks, scrolling, and typing to foreground (guarded by `focus_mismatch`) instead of silently dropping clicks, while keeping Safari background navigation keys (`PageDown`) and full Chromium/Cocoa/SwiftUI zero-focus delivery enabled.
- **Fixed Multi-Window `focus_app(window_id)` Window Raising (`Windows.swift`)**: Resolved the exact `AXWindow` matching the requested `window_id` via `_AXUIElementGetWindow` and raised/set `kAXMainAttribute` on ONLY that window instead of un-minimizing & raising all windows of the same app (preventing unrelated minimized Chrome/Safari windows from popping over the target window).
- **Verified Under Concurrent Stress**: Confirmed zero character bleed (`100%` exact match on both foreground human typing and background Chrome 202-char Chinese typing) and zero false `mouse_yield` emergency stops during aggressive concurrent `>600px` mouse sweeps.

## [0.8.0] - 2026-11-29
- **True macOS Zero-Focus Background Event Delivery (`background_pid_input` / `background_window_input`)**: Upgraded `drivers/macos/Sources/HandsDriverMac/Input.swift` so `click`, `double_click`, `right_click`, `scroll`, `drag`, `type_text`, `press_key`, and `hotkey` deliver directly to target background processes via `CGEvent.postToPid(pid)` with isolated `CGEventSource(stateID: .privateState)` and window-routed top-left local stamping — **zero foreground focus stealing (`0` app switches), zero hardware cursor warp (`0 px`), and zero global clipboard touch**!
- **Empirically Verified Across Native Cocoa/SwiftUI & Google Chrome**: Live macOS 15.8.2 verification ran a single 12-op `hands_script` simultaneously across **TextEdit** (click + ASCII/Chinese/Emoji 🚀 typing), **Calculator** (background window-routed clicks `4`, `2` → `42`), and **Google Chrome** (OCR observe → background DOM button click `C=1` → background Chinese input `后台中文测试888` → pixel-exact `480 px` div scroll + `453 px` `PageDown`) in **`2.03s` total** while `Antigravity` remained frontmost with `(0, 0)` cursor movement.
- **Layered Capability-Driven Routing (`src/engine/batch.ts` & `src/engine/script.ts`)**: `HandsEngine` automatically detects `background_pid_input` from driver `health`, routing Tier 1 (`AXPress`/`AXSetValue` on native apps) → Tier 2 (window-routed `CGEvent.postToPid` on browsers, OCR targets, coordinates, scrolls, keys & drags) → Tier 3 (foreground `ensureTargetFocused` + `focus_mismatch` guard when `prefer_background: false`, `method: "clipboard"`, browser astral emoji, or non-macOS drivers).
- **Non-Interrupting Background Safety (`HUDAndSafety.swift`)**: Added `allow_mouse_yield` to `hud_show` so pure background zero-focus steps keep the global `Esc` emergency stop armed while disabling `mouse_yield` — letting users freely move their mouse and work in foreground apps without triggering false takeovers.

## [0.7.4] - 2026-11-29
- **Frontmost Focus Guard (`focus_mismatch`) Against Accidental Wrong-App Typing**: Added `HandsEngine.ensureTargetFocused()` across coordinate `click`, `type_text`, `key`/`hotkey`, `scroll`, and `drag` (and automatic `activeApp`/`activeWindowId` propagation across `hands_batch` and `hands_script` steps). Verifies `capture_focus_state` & `focus_app` (`kAXFrontmostAttribute` + polling) and aborts immediately with `focus_mismatch` if the target app did not become frontmost — preventing URLs or `Enter` from ever being typed into Antigravity's chat input when Chrome isn't frontmost.
- **0.0% Idle Driver CPU & Zero Idle Memory Growth (`HUDAndSafety.swift`)**: Switched macOS global Esc & `.mouseMoved` monitors from permanent process-lifetime attachment to on-demand attachment ONLY while automation HUD is active (removing them immediately in `hud_hide`) and replaced `CGEvent(source: nil)` polling with `NSEvent.mouseLocation`, dropping idle MCP & Sidecar driver usage from `7.8% CPU / 408–955 MB` down to **`0.0% CPU / ~21 MB`**.
- **Reliable Chromium/Electron AX Tree Wakeup (`Accessibility.swift`)**: Enabled `AXEnhancedUserInterface` and `AXManualAccessibility` attributes with a `1.5s` AX messaging timeout so Chrome/Electron web DOM trees populate reliably instead of falling back to `ax=0` OCR.
- **Closed `hands_batch` Safety & Telemetry Gaps (`src/engine/batch.ts`)**: Enforced Read-Only Observe Mode (`assertCanMutate`), App Scope Lock, focus checks, and telemetry recording consistently across `hotkey`, `scroll`, `drag`, and `focus_app` batch steps, and tagged cursor restoration in `Windows.swift`.

## [0.7.3] - 2026-11-29
- **Fixed macOS Synthetic Keyboard Modifier Bleed (`Input.swift`)**: Switched synthetic keyboard `CGEvent`s to a clean private `CGEventSource(stateID: .privateState)`, explicitly cleared `flags = []` on Unicode keystrokes, and actively released synthetic modifier state after hotkeys (`Cmd+A`/`Cmd+V`/etc.) — preventing `Cmd+A` followed by `'t'` from accidentally triggering `Cmd+T` (New Tab) in Chrome.
- **Fixed Consecutive Lossless Clipboard Paste Race (`Input.swift`)**: Increased `pboard` IPC commit wait to `50ms`, extended post-`Cmd+V` renderer consumption window to `200ms` for Chromium/Electron apps, and verified `NSPasteboard.changeCount` before restoring the user's previous clipboard so back-to-back form field pastes never collide.
- **Reliable Browser Form Inputs (`src/engine/batch.ts`)**: Skipped silent background `AXSetValue` on web browsers (matching `AXPress`) so React/Vue controlled inputs reliably fire `input`/`change` listeners.
- **End-to-End Automated npm OIDC Publishing**: Upgraded `.github/workflows/publish-npm.yml` to trigger automatically via `workflow_run` when `Release` finishes green, publishing with cryptographic Sigstore Provenance attestation.

## [0.7.2] - 2026-11-29
- **Fixed macOS Driver Memory Leak During Long Live Preview Sessions (-93% RAM)**: Wrapped every request in `main.swift`'s background stdin loop inside `autoreleasepool` and replaced AppKit `NSBitmapImageRep` encoding with direct CoreGraphics `ImageIO` (`CGImageDestinationCreateWithData`), eliminating unbounded autorelease memory growth (120-frame live benchmark plateaued flat at ~102 MB vs 1.49 GB before).
- **39× Faster ScreenCaptureKit Window Capture (2,741ms → 70ms median)**: Passed `maxWidth` directly into `SCStreamConfiguration` for GPU-side downscaling (with `queueDepth = 1`, `onScreenWindowsOnly: true` fast path, and `1.8s` timeout guard), preventing IOSurface pool exhaustion and 2.5s ScreenCaptureKit timeouts during continuous live streaming.
- **3-Tier Adaptive Sidecar Idle Backoff**: Upgraded `HandsSidecarServer` live streaming to automatically step down from `0.75s` (active) → `2.2s` (warm idle) → `5.0s` (deep idle after 90s + 5 identical frames), while instantly snapping back to `180ms` post-action refresh on any desktop activity.
- **Stronger Multi-Step `hands_script` Batching Guidance**: Updated `plugin/rules/AGENTS.md` and `plugin/skills/computer-use/SKILL.md` with repeated web-form and multi-page wizard `hands_script` patterns to cut multi-turn LLM round-trip latency.

## [0.7.1] - 2026-11-29
- **True Real-Time Sidecar Live Preview (`Hands Live Console`)**: Added an adaptive background viewport streaming engine (`ScreenCaptureKit` on macOS, zero focus stealing, zero MCP latency overhead) that streams live target window frames over SSE (~180ms post-action refresh, ~0.75s active / ~2.2s idle with pixel deduplication and zero-flicker double-buffered swapping) without flooding milestone `frame_history` or timeline stats.
- **Sidecar Live Controls & Window Pinning (`POST /api/live`)**: Added a `● Live: ON / ○ Live: PAUSED` toggle, pulsing `LIVE` cadence badge, and per-window **`Watch`** button in the Windows tab to pin live preview to any window without bringing it to the foreground.
- **Eliminated False-Positive `mouse_yield` Emergency Stops on macOS**: Tagged all synthetic driver `CGEvent`s (`0x4147484E`), warped the hardware cursor via `CGWarpMouseCursorPosition` on `click`/`scroll`/`drag`/`moveMouse`, and switched `SafetyGuard` to track real incremental user pointer movement (`>240px` across `>=2` moves within `0.7s`) instead of comparing stale cursor coordinates.
- **Reliable Browser Web UI Clicking & Lean Chrome AX Trees**: Skipped silent background `AXPress` on web browsers (Chrome/Edge/Safari/Firefox/Arc/Brave/etc.) so React/Vue SPA clicks execute reliably, added viewport-bounds culling in `Accessibility.swift` to drop off-screen DOM nodes, and improved macOS stale-TCC Accessibility troubleshooting hints.
- **Smart OCR Ranking & Spatial `hands_script` Helpers**: Added `src/engine/matcher.ts` with icon-prefix noise stripping (`stripOcrIconNoise`) and compact-label scoring for translated/browser UIs, plus `item.bounds`/`item.center`, cross-realm `RegExp` matching, `findItem`, `findBelow`, `findNear`, and `isNearBottom` inside `hands_script`.

## [0.7.0] - 2026-11-27
- **Hands Live Console Cockpit Upgrade**: Added a 12-frame **Frame History Scrubber** (`GET /api/frame?id=...`) to replay past screenshots & click target reticles, plus live **Read-Only Observe Mode** and **App Scope Lock** (`POST /api/policy`) enforced in real time across `HandsEngine`, `HandsScriptRunner`, and MCP tools.
- **Zero-Schema-Exploration Fast-Path**: Embedded exact `hands_script` schema and API reference directly in `SKILL.md` to eliminate cold-start MCP schema exploration overhead.
- **macOS Multi-Monitor & Mixed-DPI Hardening**: Fixed `ScreenCaptureKit` capture scaling to resolve the exact `backingScaleFactor` of the display containing the target window (handles 2× Retina + 1× external monitors & negative coordinates), and anchored the floating HUD status pill to the target window's monitor using authoritative Quartz display bounds.
- **Windows Prebuilt Binary Compression**: Enabled `EnableCompressionInSingleFile` + stripped debug symbols in `HandsDriverWin.csproj` & `release.yml`, shrinking the Windows x64 binary by >60%.
- **Linux Wayland + AT-SPI2 Bridge**: Upgraded `drivers/linux` with native Wayland support (`hyprctl` / `swaymsg` windows, `grim` screenshots with real PNG dimensions, `wl-copy` / `wtype` / `ydotool` input) and an optional Python AT-SPI2 accessibility bridge for `ax_snapshot`.
- **Always-Green Release Workflow + Animated Demo**: Split optional npm OIDC publishing into `.github/workflows/publish-npm.yml` and added an animated README walkthrough (`docs/media/demo-walkthrough.gif`).

## [0.6.2] - 2026-11-27
- **macOS Bilingual App Resolution (`Notes` ↔ `备忘录`, `Calculator` ↔ `计算器`, etc.)**: `list_windows`, `resolveWindow`, and `focus_app` now match `localizedName`, `.app` bundle filename, `bundleIdentifier`, and localized display names across `/Applications` and `/System/Applications` with a 2s startup poll — fixing `window_not_found` on localized macOS systems.
- **Batched macOS AX IPC (`AXUIElementCopyMultipleAttributeValues`)**: Replaced 14–15 per-node serial IPC calls with a single batched Mach IPC call plus lazy action/settable probing, dramatically accelerating `hands_observe` on large macOS apps like Notes, Finder, and Safari.
- **Proxy-Aware Prebuilt Driver Downloader**: Added automatic `curl -fsSL` fallback (honoring `HTTPS_PROXY` / `ALL_PROXY` / macOS system proxies) and `ANTIGRAVITY_HANDS_RELEASE_BASE_URL` mirror support with strict SHA-256 verification.

## [0.6.1] - 2026-11-27
- **Automated npm Trusted Publishing (OIDC + Provenance)**: Added `publish-npm` job to `.github/workflows/release.yml` so every `v*` release automatically publishes prebuilt drivers to GitHub Releases first and then publishes the verified npm package with cryptographic provenance attestation.

## [0.6.0] - 2026-11-27
- **Antigravity Desktop App Native Sidecar (`Hands Live Console`)**: Added native `sidecars/hands_console/sidecar.json` (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) and zero-dependency HTTP/SSE live console backend (`antigravity-hands sidecar`).
- **Real-Time Telemetry & One-Click Emergency Stop**: Added atomic cross-process `TelemetryStore` streaming live screenshots, Set-of-Marks captures, click target reticles, action timeline (`BG AX` / `UI` / `SCRIPT` / `OBSERVE` / `BLOCKED`), KPI metrics, and instant one-click Emergency Stop that signals active drivers (`SIGUSR1`) and halts in-flight `hands_script` / `hands_batch` loops.
- **Interactive Window Switcher & Diagnostics**: Inspect visible/minimized desktop windows, un-minimize/focus or capture SoM frames directly from the Aux Pane, and view real-time driver permissions & capabilities.
- **npm Packaging Hygiene**: Normalized `bin` (`dist/cli.js`) and `repository.url` (`git+https://...`) fields for zero-warning npm publishing.

## [0.5.1] - 2026-11-27
- **Zero-Compile `npx` Distribution**: `npx -y antigravity-hands install` now downloads the platform-matched prebuilt native driver from GitHub Releases, strictly verifies it against `SHA256SUMS.txt`, and ad-hoc signs it on macOS.
- **Self-Contained Plugin Runtime**: Installer copies compiled runtime (`dist/`, `package.json`) and native binary (`bin/`) into `<pluginDir>/runtime/`, ensuring installed Antigravity plugins keep working permanently after ephemeral `npx` caches are cleaned.
- **macOS Intel (`x64`) Prebuilt Binary**: Release pipeline now builds and publishes all 4 prebuilt drivers (`macos-arm64`, `macos-x64`, `windows.exe`, `linux-x64`) with `SHA256SUMS.txt`.

## [0.5.0] - 2026-11-27
- **macOS In-Memory `ScreenCaptureKit`**: Upgraded silent window capture & OCR from shelling out to `screencapture` temp PNG files to native macOS 14+ `SCScreenshotManager.captureImage` in-memory frames (with seamless `screencapture -l` fallback).
- **Compact `hands_script` Returns**: Added `obs.lines` (deduplicated text array) and `obs.items` (`{ref, role, label, value}`) to `hands.observe()` inside scripts, plus automatic nested-observe compaction and output length capping to prevent host temp-file spill (`output.txt`).
- **Open-Source Showcase**: Added live Set-of-Marks visual demo (`docs/media/som-demo.png`) and full v0.5.0 documentation.

## [0.4.0] - 2026-11-27
- **Codex-Style Persistent JS Sandbox (`hands_script`)**: Added zero-dependency `node:vm` async JavaScript sandbox with `hands` API, cross-turn persistent `state`, FIFO serial execution queue, `max_ops` & timeout guardrails, and full safety/HUD/`Esc` enforcement.
- **Native High-Speed `repeat`**: Added native `repeat` + `delay_ms` bursting on `key` and `scroll` across macOS, Windows, and Linux with per-step `Esc` abort checks.
- **Fast Compact Outputs & JPEG Default**: Switched `hands_screenshot` default to compact JPEG (`max_width: 1024`) and single-line compact formatting for `marks`, `hands_batch`, and `hands_status`.

## [0.3.0] - 2026-11-27
- **4-Step Smart macOS `focus_app`**: Added `unhide` → `activate` → `AXMinimized=false` + `AXRaise` → LaunchServices reopen/launch, returning fresh `window_id` and `bounds`.
- **Blank/Black Frame Guard**: Added `<0.2ms` 16×16 sampling check returning `window_not_visible` instead of passing black minimized frames to the model.
- **Lean 12-Tool Surface + Compact `hands_list_windows`**: Grouped `[VISIBLE]` & `[MINIMIZED / OTHER SPACE]` windows in one compact call (~85% smaller); shortened MCP namespace to `antigravity-hands_cua/*`.
- **Apple Silicon Codesign Fix**: Updated `build:macos` to unlink before copy + ad-hoc `codesign --force --sign -` to avoid kernel inode signature `SIGKILL`.

## [0.2.0] - 2026-11-27
- **Hybrid `hands_observe` + Set-of-Marks (`annotate: true`)**: Added AX + native offline Chinese/English OCR fusion, numbered SoM badge rendering (`@m1..@mN`), and direct `ocr_text` clicks with destructive-action safety checks.
- **Full Windows & Linux Drivers**: Implemented Windows UIA tree + `WDA_EXCLUDEFROMCAPTURE` click-through HUD + `WH_KEYBOARD_LL` `Esc` hook, and Linux window/clipboard/screenshot/`tesseract` OCR support.
- **Live `<1ms` Stop Hook (`SIGUSR1`)**: Added PID registration and `SIGUSR1` signaling so Antigravity `Stop` hooks immediately hide HUDs and release modifier keys.

## [0.1.0] - 2026-11-27
- Initial cross-platform TypeScript MCP Core, SafetyPolicyEngine, SnapshotStore, BatchEngine, macOS Swift driver, and native Antigravity plugin bundle.
