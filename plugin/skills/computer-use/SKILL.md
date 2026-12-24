---
name: computer-use
description: Control native desktop applications across macOS, Windows, and Linux via Antigravity Hands (Codex-style persistent JS sandbox `hands_script`, batched AX + OCR observe, Set-of-Marks grounding, bilingual app matching, lossless CJK input, HUD glow, Live Console Sidecar, and Esc emergency stop). Trigger with /computer-use or when the user asks to inspect or operate a native desktop app.
---

# Antigravity Hands (`/computer-use`)

Use the `antigravity-hands_cua` MCP tools to inspect and operate desktop apps reliably across macOS, Windows, and Linux. **Never fall back to raw `osascript` or `open -a` shell hacks when `hands_*` tools can do the job.**

## Fast-Path Rule (Zero Extra Schema Lookups!)

**For any multi-step, loop, or desktop task, call `antigravity-hands_cua/hands_script` IMMEDIATELY using the exact schema below — do NOT waste turns reading the schema files of the other 12 `hands_*` tools first!**

### Exact `hands_script` Tool Input Schema
```json
{
  "code": "string (required) — async JS body with await & return",
  "reset": "boolean (optional, default false) — clear persistent `state`",
  "timeout_ms": "number (optional, default 30000, max 120000)",
  "max_ops": "number (optional, default 80, max 200)",
  "show_hud": "boolean (optional, default true) — screenshot-invisible HUD glow",
  "restore_focus": "boolean (optional, default false)",
  "restore_cursor": "boolean (optional, default false)",
  "reset_emergency_stop": "boolean (optional, default false)"
}
```

### Complete `hands` Sandbox API (inside `code`)
- `await hands.windows(app?)` → `WindowInfo[]` (`{ window_id, pid, app, title, bounds, is_frontmost, is_minimized }`)
- `await hands.focus(appOrOpts)` → `{ ok, app, pid, window_id, title, bounds, unminimized, relaunched }` — supports bilingual macOS names (`"Notes"` ↔ `"备忘录"`, `"Calculator"` ↔ `"计算器"`, `"WeChat"` ↔ `"微信"`), cold-launches if closed, un-minimizes Dock windows!
- `const obs = await hands.observe(appOrOpts)` → `{ snapshot_id, strategy, app, window_id, window_title, window_bounds, ax_count, ocr_count, lines, items, find(strOrRegex, opts?), findItem(strOrRegex, opts?), findBelow(anchor, pattern, opts?), findNear(anchor, pattern, opts?), isNearBottom(refOrItem, marginRatio?), includes(text) }` — batched AX (`@e1..`) + automatic offline CJK/EN OCR (`@m1..`). Each item carries `{ ref, role, label, value, bounds, center }`. Smart matcher automatically prefers short/icon-prefixed button labels (e.g. `"/ Edit"`, `"夕编辑"`, `"上传图片.."`) over long paragraphs. Return `obs.lines` or compact fields, not the raw full object.
- `await hands.click(refOrOpts)` / `hands.doubleClick(refOrOpts)` / `hands.rightClick(refOrOpts)` — accepts `"@e3"`, `"@m5"`, `"OCR text"`, or `{ ref?, app?, window_id?, label?, role?, ocr_text?, exclude_text?, x?, y?, allow_destructive?, prefer_background? }`. On macOS, defaults to **zero-focus background delivery** (`AXPress` on native apps or window-routed `CGEventPostToPid` on Chrome/Electron/OCR/coords with `0 px` cursor warp & `0` focus steals); pass `{ prefer_background: false }` to force a foreground click. Before opening a dropdown near the bottom edge, check `obs.isNearBottom(item)` and scroll down slightly so popovers aren't clipped.
- `await hands.type(text, refOrOpts?)` (or `hands.type({ text, ref?, app?, window_id?, clear_first?, method?, prefer_background? })`) — on macOS, defaults to **zero-focus background delivery** (`AXSetValue` or Unicode `CGEventPostToPid` for ASCII/CJK without touching the user's clipboard); automatically falls back to foreground lossless clipboard paste when `prefer_background: false`, `method: "clipboard"`, or sending astral emoji to browsers. Refuses password fields.
- `await hands.key(keyOrChord, { app?, window_id?, modifiers?, repeat?, delay_ms?, prefer_background? })` (or `hands.key({ key|keys, ... })`) — e.g. `hands.key(["cmd", "n"])` or `hands.key("pagedown", { app: "Google Chrome", repeat: 29, delay_ms: 35 })`. Delivers in background when `app`/`window_id` is known on macOS.
- `await hands.scroll(x, y, deltaY, { app?, window_id?, delta_x?, repeat?, delay_ms?, prefer_background? })` (or `hands.scroll({ x, y, delta_y?, ... })`) / `await hands.drag(x1, y1, x2, y2, durationMs?, { app?, window_id?, prefer_background? })` — zero-focus background delivery on macOS when target `app`/`window_id` is known (`0 px` cursor move).
- `await hands.wait(ms)` (alias: `hands.sleep(ms)`) / `await hands.waitFor({ app?, window_id?, ocr_text?, label?, role?, timeout_ms? })` — inherits the script's active `app`/`window_id` when omitted and aborts cleanly on script timeout.
- `await hands.screenshot({ app?, window_id?, annotate?: true, max_width?: 1024, format?: "jpeg"|"png" })` — streams live to **Hands Live Console** and attaches the image to the tool result!
- Persistent `state` object survives across `hands_script` turns; `log(...)` records short trace messages.

### Single-Step Tools (only when a 1-call lookup suffices)
- `hands_list_windows({ app?, include_minimized?: true })`
- `hands_observe({ app?, window_id?, mode?: "auto"|"ax"|"ocr"|"both", include_ocr?: boolean })`
- `hands_screenshot({ app?, window_id?, annotate?: true, max_width?: 1024 })`
- `hands_focus_app({ app?, window_id?, launch?: true })`
- `hands_status({ reset_emergency_stop?: false })` — also reports recent 24h runtime audit anomaly counts (`antigravity-hands report` for details)

## Speed & Safety Heuristics

1. **Always batch multi-step workflows, forms, and multi-page web wizards into ONE `hands_script`** (avoids 30s+ per-turn LLM round-trips! On macOS, you can operate background windows — including Google Chrome, Notes, Calculator, and TextEdit — **without calling `hands.focus()`** as long as the window is visible on any monitor or Space, so the user can keep working uninterrupted in the foreground. Call `hands.focus(app)` only when you need to launch a closed app, un-minimize a Dock window, or explicitly bring a stubborn canvas/fullscreen app to the front):
   ```js
   // Example A: Desktop app navigation
   await hands.focus("WPS Office");
   await hands.doubleClick({ app: "WPS Office", ocr_text: "目标文件.pptx" });
   await hands.waitFor({ app: "WPS Office", ocr_text: "/38", timeout_ms: 8000 });
   await hands.key("pagedown", { repeat: 29, delay_ms: 35 });
   await hands.wait(250);
   const p30 = await hands.observe("WPS Office");
   return { title: p30.window_title, lines: p30.lines.slice(0, 10) };

   // Example B: Repeated browser form rows in ONE turn (instead of 10+ single-step turns)
   for (const rec of [{ name: "@", ip: "1.2.3.4" }, { name: "www", ip: "1.2.3.4" }]) {
     let obs = await hands.observe("Google Chrome");
     await hands.click(obs.findItem("添加记录").ref);
     await hands.wait(400);
     obs = await hands.observe("Google Chrome");
     await hands.type(rec.name, { ref: obs.findItem("名称").ref });
     await hands.type(rec.ip, { ref: obs.findItem("IPv4").ref });
     await hands.click(obs.findItem("保存").ref);
     await hands.wait(600);
   }
   return (await hands.observe("Google Chrome")).lines.slice(0, 20);
   ```
2. **Never manually calculate thumbnail scroll offsets**: Use `hands.key("pagedown", { repeat: N - 1, delay_ms: 35 })` or `home`/`end` shortcuts.
3. **Safety & Interrupts**:
   - **`policy_blocked`**: Covers destructive actions (Send/Delete/Pay), Read-Only Observe Mode, and App Scope Lock. Ask the user before overriding.
   - **`secure_field_refused`**: Ask the user to type passwords/2FA manually.
   - **`emergency_stop`**: Halt immediately when the user presses `Esc`, moves the mouse away, or clicks Stop in Live Console.
4. **Antigravity Desktop App Live Console Sidecar**:
   - Surface this one-click link when operating desktop apps from Antigravity Desktop App:
     `[Hands Live Console](sidecar://antigravity-hands/hands_console/ui.html)`
