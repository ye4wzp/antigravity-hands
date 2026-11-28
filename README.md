<div align="center">
  <img src="https://raw.githubusercontent.com/ye4wzp/antigravity-hands/main/plugin/assets/logo.svg" alt="Antigravity Hands Logo" width="76" />
  <h1>Antigravity Hands</h1>
  <p><strong>Give Google Antigravity Codex-level hands and eyes across macOS, Windows, and Linux.</strong></p>
  <p>
    <a href="https://www.npmjs.com/package/antigravity-hands"><img src="https://img.shields.io/npm/v/antigravity-hands?color=0ea5e9&label=npm" alt="npm version" /></a>
    <a href="https://github.com/ye4wzp/antigravity-hands/releases/latest"><img src="https://img.shields.io/github/v/release/ye4wzp/antigravity-hands?color=6366f1&label=release" alt="GitHub release" /></a>
    <a href="https://github.com/ye4wzp/antigravity-hands/actions/workflows/ci.yml"><img src="https://github.com/ye4wzp/antigravity-hands/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-1e293b" alt="Platforms" />
    <img src="https://img.shields.io/badge/node-%3E%3D22-339933" alt="Node 22+" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" /></a>
  </p>
  <p>
    <strong>English</strong> · <a href="./README_ZH.md">简体中文</a> · <a href="./CHANGELOG.md">Changelog</a> · <a href="./docs/ARCHITECTURE.md">Architecture</a>
  </p>
</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/ye4wzp/antigravity-hands/main/docs/media/hero-showcase.png" alt="Antigravity Hands v0.7.4 live showcase: Antigravity.app Real-Time Live Console Sidecar (70ms GPU stream, 0.0% idle CPU), macOS Notes CJK + 78 Set-of-Marks capture in 4.47s, and 100% background AXPress Calculator" width="100%" />
  <br />
  <sub>Real macOS captures (<code>v0.7.4</code>): Antigravity.app native <b>Hands Live Console</b> Sidecar with <b>70 ms</b> GPU real-time live streaming &amp; <b>0.0%</b> idle CPU (left), single-script cold-launch &amp; lossless CJK writing on Notes with 78 Set-of-Marks badges in <b>4.47s</b> (center), and 100% background zero-cursor-steal <code>AXPress</code> on Calculator in <b>2.86s</b> (right).</sub>
</p>

---

**`antigravity-hands`** is an open-source, native **Computer Use plugin, MCP server, and Antigravity Desktop App Sidecar** built specifically for **Google Antigravity** (`agy` CLI, **Antigravity Desktop App**, and **Antigravity IDE**).

Instead of slow, cursor-hijacking screenshot loops, it combines **batched accessibility-tree control**, a **Codex `cua_repl`-inspired persistent JS sandbox (`hands_script`)**, **in-memory `ScreenCaptureKit` + offline CJK/English OCR**, **Set-of-Marks numbered grounding**, **lossless CJK clipboard input**, **screenshot-invisible HUD glow**, **one-click Emergency Stop**, and **zero-compile `npx` installation**.

## One-Command Install

Requires **Node.js 22+** — no Xcode, Swift, .NET, or Rust toolchain needed. The installer downloads the SHA-256-verified prebuilt native driver for your OS/arch (with automatic proxy-aware `curl` fallback) and installs a self-contained plugin + Sidecar into Antigravity:

```bash
npx -y antigravity-hands install
npx -y antigravity-hands doctor
```

> Want a project-local install instead? Run `npx -y antigravity-hands install --workspace`.

---

## Real-World Benchmarks (Apple Silicon · macOS 15.8 · `v0.7.4`)

| Real-World Task | Typical Screenshot MCP | Antigravity Hands (`v0.7.4`) |
| :--- | :--- | :--- |
| **GPU-Scaled Live Preview** (`960px` JPEG, 120 frames) | CLI temp PNGs (`~1–3s`/frame), leaks RAM | **`70 ms` median** (`65–75 ms`, **39× faster**) · **`~102 MB` flat RSS** (**-93% RAM** vs `1.49 GB`) |
| **Idle Driver Footprint** (MCP + Sidecar standby) | Continuous polling / heavy daemon | **`0.0% CPU` · `21 MB` RSS** via on-demand Esc/mouse monitors (down from `7.8% CPU / 408–955 MB`) |
| **Chrome Web DOM Batched AX Observe** (89 live nodes) | Drops to `ax=0` or `3–4s` Vision OCR | **`87 ms` median** (`80–121 ms`) via `AXEnhancedUserInterface` DOM wakeup |
| **Frontmost Focus Safety Guard** (`focus_mismatch`) | Blindly types URLs / `Enter` into chat box | **`0.2 ms` check**; verifies target is frontmost and aborts cleanly if another app is active |
| **Calculator `128 × 64 = 8192`** (8 presses + verify + SoM) | 8–10 LLM turns, hijacks cursor | **`2.86s`** in **1 script** · **100% background `AXPress`** (`11–31ms`/press, `0 px` cursor move) |
| **macOS Notes AX Observe (200 nodes) + Cold-Launch CJK** | Fails on localized OS names / IME garble | **`552 ms`** batched AX (**5.4× faster** than serial AX) · **`4.47s`** full script + 78 SoM marks |
| **Cloudflare + Dynadot Multi-Site DNS &amp; SSL Migration** | Fragile SPA clicks &amp; focus race failures | **`80 / 80` actions OK (100%)**, `0` false `emergency_stop`, **`11.33s`** total local driver time |

<sub>*Methodology: Measured live on Apple Silicon macOS 15.8.2 · Node v24.12 against `macos-swift v0.7.4` (tool execution time excluding LLM think time). Live preview benchmarks measured 120 sequential GPU-downscaled `ScreenCaptureKit` + `ImageIO` JPEG frames on an active Chrome window (`100.6 → 102.5 MB` plateau across frames 40–120 vs `1,495 MB` / `2,741 ms` in `v0.7.1`). Idle CPU/RAM measured via `ps` after detaching on-demand monitors (`0.0% CPU / 21.1 MB` vs `7.8% CPU / 408–955 MB` in `v0.7.3`).*</sub>

---

## Why Antigravity Hands?

| Capability | Typical Screenshot MCP | Antigravity Hands (`v0.7.4`) |
| :--- | :--- | :--- |
| **Multi-Step Loops** | 1 LLM turn per click/scroll | **Codex-style `hands_script` JS sandbox** (`if`/`for`/`while`, persistent `state`, spatial `findBelow`/`findNear`) + native `repeat` bursting |
| **Element Targeting** | Fragile pixel coordinates | **Hybrid `hands_observe`** (batched AX + `AXEnhancedUserInterface` Chrome DOM wakeup + smart OCR noise stripping) + **Set-of-Marks** badges |
| **Live Preview &amp; Capture** | Slow CLI temp PNGs (1.5MB+) | **70 ms GPU `ScreenCaptureKit` + `ImageIO`** · **3-tier adaptive SSE Live Console (`0.8s / 2s / 5s`)** · `0.0%` idle CPU · `<0.2ms` blank-frame guard |
| **Focus Safety &amp; Browsers** | Hijacks screen; types into wrong app | **Background AX/UIA first**; browser-smart real clicks/inputs; **`0.2ms` frontmost focus guard (`focus_mismatch`)**; bilingual app matching (`Notes` ↔ `备忘录`) |
| **Chinese / CJK / IME** | Garbled keys or `Cmd+T` modifier bleed | **Clean `privateState` `CGEventSource`** (zero modifier bleed) + **`changeCount`-guarded lossless clipboard** backup &amp; restore |
| **Human-in-the-Loop UX** | Blind cursor movement | **Screenshot-invisible window glow HUD + click pulse**, on-demand **`Esc` &amp; mouse-takeover stop**, `<1ms` `SIGUSR1` Stop hook |
| **Antigravity.app Native** | Manual JSON wiring | Full **Antigravity Plugin + Aux Pane Sidecar (`Hands Live Console`)** with live streaming, per-window `Watch`, 12-frame scrubber &amp; Safety Cockpit |

---

## Antigravity Desktop App Native Sidecar (`Hands Live Console`)

When installed in **Antigravity Desktop App**, `antigravity-hands` registers a native right-hand Aux Pane Sidecar (`sidecar://antigravity-hands/hands_console/ui.html`) with zero external CDN dependencies:

<p align="center">
  <img src="https://raw.githubusercontent.com/ye4wzp/antigravity-hands/main/docs/media/demo-walkthrough.gif" alt="Antigravity Hands v0.7.4 animated walkthrough showing 70ms GPU live preview Sidecar, 87ms Chrome AX wakeup, 78 Set-of-Marks capture, 100% background AXPress, Window Watch, Safety Cockpit, and before/after benchmarks" width="92%" />
</p>

- **True Real-Time Live Preview (`● Live: ON / PAUSED`)**: Streams target windows silently in the background via GPU-scaled `ScreenCaptureKit` (~70ms/frame, `180ms` post-action burst, 3-tier adaptive `0.8s / 2.2s / 5s` cadence, pixel deduplication, zero flicker) without adding latency to MCP calls
- **12-Frame Milestone History Scrubber**: Live preview ticks refresh the viewport smoothly without flooding the 12-frame snapshot scrubber or timeline KPIs
- **Live Safety Cockpit &amp; Per-Window `Watch`**: Toggle **Read-Only Observe Mode** (enforced across all tools &amp; batch steps), lock **App Scope**, or click **`Watch`** on any window in the Windows tab to stream it live without bringing it to the foreground
- **One-Click Emergency Stop / Resume**: Signals active drivers (`SIGUSR1`) and halts running `hands_script` loops in `<1ms`

You can also launch the Live Console standalone in any browser:

```bash
npx -y antigravity-hands sidecar --port 48120
```

---

## Codex-Style `hands_script` Example

Drive complex multi-step workflows in **one `hands_script` call** — every op remains guarded by frontmost focus verification, password-field refusal, destructive-action gating, HUD glow, and `Esc` emergency stop:

```js
await hands.focus("Notes");                                   // bilingual cold-launch → 备忘录 + frontmost verify
const obs = await hands.observe("备忘录");                     // batched AX IPC (5.4× faster)
await hands.key(["cmd", "n"]);
await hands.type("Daily Launch Checklist\n1. Verify Live Console\n2. Ship v0.7.4");
return await hands.screenshot({ app: "备忘录", annotate: true });
```

### Grant macOS System Permissions

Open **System Settings → Privacy & Security** and enable your host app (**Terminal / iTerm / Antigravity**):
1. **Accessibility**
2. **Screen & System Audio Recording**

Restart Antigravity / your terminal once after granting permissions, then try:

```text
/antigravity-hands:computer-use Open Calculator, compute 128 × 64 in the background without stealing focus, and capture a Set-of-Marks screenshot.
```

Press **`Esc`** (or move your mouse sharply away, or click **Stop · Esc** in Live Console) at any time to immediately halt automation and release all modifier keys.

---

## MCP Tools (13 High-Cohesion Tools)

| Tool | Purpose |
| :--- | :--- |
| `hands_script` | **Codex-style persistent async JS sandbox** for loops, conditionals, and multi-step workflows |
| `hands_observe` | Hybrid observer (`mode: "auto" \| "ax" \| "ocr" \| "both"`) merging batched `@e1` AX + `@m1` offline OCR |
| `hands_screenshot` | Silent window capture (compact JPEG) with `annotate: true` Set-of-Marks numbered badges |
| `hands_list_windows` | Single-call compact `[VISIBLE]` + `[MINIMIZED / OTHER SPACE]` listing with bilingual app filter |
| `hands_focus_app` | Smart 4-step wake (bilingual launch → unhide → activate → un-minimize → reopen) returning `window_id` & `bounds` |
| `hands_click` | Click / double-click / right-click by `@ref`, semantic `{label, role}`, `ocr_text`, or `(x, y)` |
| `hands_type_text` | Lossless CJK/Unicode clipboard paste or background `AXSetValue` (blocks password fields) |
| `hands_key` | Single key or shortcut chord with native `repeat` & `delay_ms` bursting |
| `hands_scroll` / `hands_drag` | Scroll (with native `repeat`) and smooth mouse drag |
| `hands_wait_for` | Poll live AX tree or native OCR until target appears |
| `hands_batch` | Linear multi-step batching with auto HUD glow and optional `final_observe: true` |
| `hands_status` | Compact health, permissions, capabilities, and emergency-stop check/reset |

---

## Platform Support Matrix

| Platform | Prebuilt Binary | Driver Implementation |
| :--- | :--- | :--- |
| **macOS** (Apple Silicon & Intel) | `macos-arm64` · `macos-x64` | `drivers/macos` (Swift) — In-memory `ScreenCaptureKit` with multi-monitor mixed-DPI scaling, batched AX IPC + background `AXPress`/`AXSetValue`, bilingual app matching, Vision CJK OCR, SoM badges, lossless clipboard, smart un-minimize, blank-frame guard, native `repeat`, monitor-aware glow HUD + click pulse, `Esc`/mouse-yield, `SIGUSR1` Stop hook |
| **Windows** (x64) | `windows.exe` | `drivers/windows` (C# .NET 8, compressed single-file) — UIA tree + background `Invoke`/`Value`, `PrintWindow` + SoM badges, WinRT OCR, `SendInput` + native `repeat` + lossless clipboard, `WDA_EXCLUDEFROMCAPTURE` glow HUD, `WH_KEYBOARD_LL` `Esc` hook |
| **Linux** (X11 / Wayland x64) | `linux-x64` | `drivers/linux` (Rust) — X11 (`wmctrl`/`xdotool`/`xclip`/`import`) + Wayland (`hyprctl`/`swaymsg`/`wtype`/`ydotool`/`wl-copy`/`grim` with PNG bounds) + optional AT-SPI2 AX bridge + `tesseract` CJK/EN OCR |

---

## Built-In Safety Guardrails

- **Frontmost Focus Guard (`focus_mismatch`)**: Automatically focuses and verifies the target app is frontmost (`0.2ms` fast-path) before coordinate clicks, typing, hotkeys, scrolls, or drags — preventing accidental input into Antigravity's chat box.
- **Password & Secure Fields**: Always refuses reading/typing into `AXSecureTextField` / `PasswordBox` and redacts values in snapshots.
- **Credential Manager Blocklist**: Blocks `1Password`, `Keychain Access`, `Bitwarden`, `KeePassXC` by default.
- **Destructive Action Gate**: Blocks Send / Delete / Empty Trash / Pay / Submit actions (English & Chinese) unless explicitly confirmed (`allow_destructive: true`).
- **Instant Human Takeover**: On-demand `Esc` listener & mouse-takeover yield (`0.0%` idle CPU), Live Console one-click Stop, and `<1ms` `SIGUSR1` Stop hook cleanup.

---

## Build from Source (Contributors)

```bash
git clone https://github.com/ye4wzp/antigravity-hands.git
cd antigravity-hands

npm install
npm run build:all          # Builds TypeScript core + signed macOS Swift driver
npm test                   # Runs 27 unit, sandbox, sidecar & MCP protocol tests
node dist/cli.js install
node dist/cli.js doctor
```

## Documentation & License

- [Architecture Guide](./docs/ARCHITECTURE.md) · [Native Driver Protocol (v1.0)](./docs/DRIVER_PROTOCOL.md) · [Contributing Guide](./CONTRIBUTING.md)
- Licensed under [MIT](./LICENSE)
