# Security Policy

## Threat Model & Trust Boundaries

Antigravity Hands grants an AI agent controlled desktop observation and input capabilities under the host user's OS account. Because the agent operates on your desktop, understand these boundaries:

1. **`hands_script` (`node:vm`) is NOT a hostile-code security sandbox.**
   - Per Node.js documentation, `node:vm` provides an isolated scripting namespace (separate global realm, `state` persistence, `max_ops`, and timeout cancellation) to prevent accidental bugs and keep outputs compact — it is **not** a hardened boundary against deliberately malicious JavaScript.
   - Only run `hands_script` in trusted Antigravity sessions with prompts/models you trust. Treat untrusted web page or document text as data, never executable instructions.
2. **Sidecar (`Hands Live Console`) HTTP/SSE Server.**
   - Binds strictly to `127.0.0.1` (loopback only).
   - Every `/api/*` endpoint (`GET` and `POST`, including `/api/events`, `/api/frame`, `/api/state`, `/api/diagnostics`, `/api/windows`, and `/api/health`) requires a constant-time-verified bearer token (`X-Sidecar-Token` header or `?token=` query parameter). If `ANTIGRAVITY_SIDECAR_UI_TOKEN` is unset or empty, a 24-byte `base64url` CSPRNG token is generated at startup.
   - Enforces `Host` and `Origin` loopback checks (no wildcard `Access-Control-Allow-Origin: *`), `Content-Type: application/json` on `POST`, and `SafetyPolicyEngine` checks on capture, live watch, and focus routes.
   - Note: Local processes running as the same OS user can read `~/.gemini/antigravity-hands/` (protected at `0700`/`0600`) or inspect process state; protect your OS user session accordingly.
3. **Credentials & Sensitive Apps.**
   - Native drivers redact password/secure field values (`is_secure: true`, `value: null`) before sending snapshots over stdio and refuse typing/actions into them.
   - `SafetyPolicyEngine` blocks common credential managers (including versioned prefixes such as `1Password 7` and common bundle IDs) by default and redacts their window titles in `hands_list_windows`.
   - Never type passwords, recovery keys, or 2FA codes through an agent.
4. **Local Audit Logs & Telemetry Privacy.**
   - Audit logs (`~/.gemini/antigravity-hands/audit-YYYY-MM-DD.jsonl`, `0600`, 7-day retention) record tool names, app names, durations, error codes, and anomaly tags — not raw typed text or screenshot pixels.
   - Screenshot telemetry frames are stored under `~/.gemini/antigravity-hands/frames/` (`0700`/`0600`, capped at 12 frames) and can be cleared via Sidecar `Clear History`.
   - POSIX driver PID files and macOS `COPYFILE_FICLONE` isolated driver clones live under `~/.gemini/antigravity-hands/run/` (`0700`), never world-writable `/tmp`.
5. **Prebuilt Driver Downloads.**
   - `antigravity-hands install` downloads driver binaries strictly over `https://` (enforcing HTTPS-only redirects and a 250 MB size cap), verifies SHA-256 checksums against `SHA256SUMS.txt`, ad-hoc signs macOS binaries before atomic rename, and stages plugin updates with rollback on failure.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for suspected security vulnerabilities.

Instead, report privately via **GitHub Security Advisories** ("Report a vulnerability" under the repository's **Security** tab):
https://github.com/ye4wzp/antigravity-hands/security/advisories/new

Include:
- Affected version (`antigravity-hands --version`), OS, and driver (`macos-swift` / `windows-dotnet` / `linux-rust`).
- Clear reproduction steps or proof-of-concept.
- Expected vs. actual security behavior and impact assessment.

We will acknowledge receipt within 5 business days and coordinate a fix and disclosure timeline.
