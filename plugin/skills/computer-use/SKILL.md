---
name: computer-use
description: Control native desktop applications across macOS, Windows, and Linux via Antigravity Hands (Codex-style persistent JS sandbox `hands_script`, hybrid AX + OCR observe, Set-of-Marks numbered screenshot grounding, smart un-minimize/reopen, native key/scroll repeat, lossless CJK input, HUD glow, and Esc emergency stop). Trigger with /computer-use or when the user asks to inspect or operate a native desktop app.
---

# Antigravity Hands (`/computer-use`)

Use the `antigravity-hands_cua` MCP tools to inspect and operate desktop apps reliably across macOS, Windows, and Linux. **Never fall back to raw `osascript` or shell mouse hacks when `hands_*` tools can do the job.**

## Fast Tool Cheat-Sheet (no need to inspect schemas first)

- **`hands_script({ code, reset?, show_hud?, restore_focus? })`** — **PREFERRED for any multi-step, loop, or conditional desktop flow!** Codex-style persistent async JS sandbox with `hands` API + persistent `state` object:
  - `await hands.windows(app?)`, `await hands.focus(app)` (un-minimizes/reopens & returns `{ window_id, bounds }`)
  - `const obs = await hands.observe(app)` (`obs.lines` clean text array, `obs.items` `{ref,role,label}`, `obs.find("text")` -> `@e`/`@m` ref, `obs.includes("30/38")`). Return `obs.lines` or extracted fields to keep responses compact!
  - `await hands.click(refOrOpts)`, `await hands.doubleClick({ app, ocr_text })`, `await hands.rightClick(...)`
  - `await hands.type("中文内容", ref?)`, `await hands.key("pagedown", { repeat: 29, delay_ms: 35 })`, `await hands.key(["cmd", "s"])`
  - `await hands.scroll(x, y, -240, { repeat: 5 })`, `await hands.wait(300)`, `await hands.waitFor({ app, ocr_text })`, `await hands.screenshot({ app, annotate: true })`
- **Single-step / quick tools**:
  - `hands_list_windows({ app? })` — compact `[VISIBLE]` + `[MINIMIZED / OTHER SPACE]` list.
  - `hands_focus_app({ app?, window_id?, launch?: true })` — wakes/un-minimizes/reopens & returns fresh `window_id` + `bounds`.
  - `hands_observe({ app?, window_id?, mode?: "auto"|"ax"|"ocr"|"both" })` — AX (`@e1..`) + automatic Chinese/English OCR (`@m1..`).
  - `hands_screenshot({ app?, window_id?, annotate?: true, max_width?: 1024 })` — compact JPEG + Set-of-Marks `#1..#N` (`@m1..`).
  - `hands_click({ ref?, app?, ocr_text?, label?, x?, y?, button?: "left"|"right", click_count?: 1|2, allow_destructive?: false })`
  - `hands_key({ key?, keys?, modifiers?, repeat?: 1, delay_ms?: 35 })`
  - `hands_batch({ steps: [...], final_observe?: true, restore_focus?: false })`

## Fast Navigation & Codex-Level Speed Heuristics

1. **Use `hands_script` for 3+ steps, loops, or navigation**: Example — open a PPT in WPS and jump straight to Slide 30 in ONE turn:
   ```js
   await hands.focus("WPS Office");
   await hands.doubleClick({ app: "WPS Office", ocr_text: "目标文件.pptx" });
   await hands.waitFor({ app: "WPS Office", ocr_text: "幻灯片", timeout_ms: 8000 });
   await hands.key("pagedown", { repeat: 29, delay_ms: 35 });
   await hands.wait(300);
   return await hands.observe("WPS Office");
   ```
2. **Never manually calculate thumbnail scroll offsets to jump pages**: In WPS / PowerPoint / Keynote / PDF viewers, use `hands.key("pagedown", { repeat: N - 1, delay_ms: 35 })` (or `home`/`end` / Go-To-Page shortcut) instead of scrolling thumbnail strips and taking repeated screenshots.
3. **Minimized / Other-Space Windows**: If an app is under `[MINIMIZED / OTHER SPACE]` or capture returns `window_not_visible`, call `hands.focus(app)` first and use the returned `window_id`.
4. **Safety & Interrupts**:
   - **`policy_blocked`**: Ask the user before setting `allow_destructive: true` on Send/Delete/Pay actions.
   - **`secure_field_refused`**: Ask the user to type passwords/2FA manually.
   - **`emergency_stop`**: Halt immediately when the user presses `Esc`, moves the mouse away, or clicks Stop in the Live Console.
5. **Antigravity Desktop App Live Console Sidecar**:
   - When operating desktop apps from **Antigravity Desktop App**, you can include this one-click sidecar link in your reply so the user can open the real-time viewport, Set-of-Marks inspector, action timeline, and one-click Emergency Stop panel:
     `[Hands Live Console](sidecar://antigravity-hands/hands_console/ui.html)`
