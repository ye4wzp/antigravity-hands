## Summary
Brief summary of the change and why it is needed.

## Checklist
- [ ] Preserves backwards compatibility with [docs/DRIVER_PROTOCOL.md](./docs/DRIVER_PROTOCOL.md) (or updates it alongside driver changes).
- [ ] Password/secure fields remain redacted inside native drivers and `SafetyPolicyEngine` guardrails are not bypassed.
- [ ] Persistence / cleanup changes remain fail-closed and preserve existing user/control data.
- [ ] `npm run typecheck` and `npm test` pass locally.
- [ ] Native driver changes verified (note if compiled locally or pending CI for other OSes).
- [ ] Docs and `CHANGELOG.md` (`[Unreleased]`) updated where behavior changed.

## Verification
```text
Paste command outputs (typecheck, test, build:macos / dotnet publish / cargo build, etc.)
```
