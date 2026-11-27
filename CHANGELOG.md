# Changelog

All notable changes to **Antigravity Hands** are documented here.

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
