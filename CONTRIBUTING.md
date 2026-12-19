# Contributing to Antigravity Hands

Thank you for helping build the best cross-platform Computer Use plugin for Google Antigravity!

## Repository Layout

- `src/` — Platform-agnostic TypeScript MCP Server, Batch Engine, Script Runner, Snapshot Store, Safety Policy Engine, Sidecar HTTP/SSE Console & Telemetry Store, Audit Logger, Antigravity Hooks Runner, and Installer CLI (zero runtime dependencies, Node 22+).
- `plugin/` — Antigravity Plugin manifest templates (`plugin.json`, `mcp_config.json`, `hooks.json`, `sidecars/hands_console/sidecar.json`, `rules/AGENTS.md`, `skills/computer-use/SKILL.md`, `assets/`).
- `drivers/macos/` — Native Swift driver (SwiftPM).
- `drivers/windows/` — Native C# (.NET 8 self-contained compressed single-file) driver.
- `drivers/linux/` — Native Rust driver (Cargo).
- `docs/` — Architecture and Driver Protocol specifications.

## Development Workflow

```bash
npm install
npm test              # Build TS core + run unit & MCP protocol tests
npm run typecheck     # Strict TypeScript check
```

### Building Platform Drivers

- **macOS**: `npm run build:macos` (requires Swift 5.10+ on macOS 14+; ad-hoc signs the binary)
- **Windows**: `cd drivers/windows && dotnet publish -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true`
- **Linux**: `cd drivers/linux && cargo clippy --all-targets && cargo build --release`

### Keeping Versions in Sync
When bumping a release version, update all 6 locations so `.github/workflows/release.yml` passes its version check:
- `package.json` (`version`)
- `plugin/plugin.json` (`version`)
- `drivers/linux/Cargo.toml` (`version`)
- `drivers/macos/Sources/HandsDriverMac/main.swift` (`DRIVER_VERSION`)
- `drivers/windows/Program.cs` (`DriverVersion`)
- `drivers/linux/src/main.rs` (`DRIVER_VERSION`)

## Implementing or Improving a Platform Driver

Every platform driver is an independent executable implementing the NDJSON stdio contract defined in [docs/DRIVER_PROTOCOL.md](./docs/DRIVER_PROTOCOL.md).

Pull requests should:
1. Preserve strict backwards compatibility with Driver Protocol v1.0.
2. Keep password/secure fields redacted inside the driver itself (defense-in-depth, never send raw password values across stdio).
3. Ensure HUD overlays are excluded from screen capture (`sharingType = .none` on macOS, `WDA_EXCLUDEFROMCAPTURE` on Windows).
4. Include tests or a driver verification transcript.
