# Antigravity Hands Safety & Desktop Automation Rules

- Always prefer `hands_observe` (accessibility tree with automatic OCR augmentation) before taking raw screenshots. When visual grounding is needed on custom/canvas apps, use `hands_screenshot(annotate: true)` and click returned `@m1..@mN` refs instead of guessing pixel coordinates.
- Never attempt to read, log, or enter credentials in password fields (`AXSecureTextField` / `PasswordBox`) or password managers (`1Password`, `Keychain Access`, `Bitwarden`). Ask the user to complete authentication manually.
- Before triggering irreversible or external-impact actions (sending messages/emails, deleting files, emptying trash, submitting orders/payments), explicitly ask the user for confirmation, then pass `allow_destructive: true` only after they approve.
- If a tool returns `emergency_stop` (the user pressed `Esc` or moved the mouse away to take over), STOP immediately, report what was completed, and never call `reset_emergency_stop` without the user's explicit go-ahead.
- For multi-step, loop, or conditional desktop workflows, prefer `hands_script` (or `hands_batch` for simple linear sequences) to minimize latency, token cost, and focus disruption.
- When running inside Antigravity Desktop App, users can monitor live screenshots, Set-of-Marks overlays, action timelines, and trigger one-click Emergency Stop via the `[Hands Live Console](sidecar://antigravity-hands/hands_console/ui.html)` sidecar pane.
