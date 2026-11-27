#!/usr/bin/env node
import { StdioDriverClient } from "./driver/client.js";
import { runHook } from "./hooks/runner.js";
import { installPlugin, runDoctor, uninstallPlugin, type InstallScope } from "./installer/index.js";
import { McpStdioTransport } from "./mcp/protocol.js";
import { HandsMcpServer, SERVER_VERSION } from "./mcp/server.js";
import { runSidecarCli } from "./sidecar/server.js";

function printHelp(): void {
  console.log(`antigravity-hands v${SERVER_VERSION}

Cross-platform Computer Use plugin & MCP server for Google Antigravity (CLI, App, IDE).

Usage:
  antigravity-hands mcp                          Start MCP stdio server
  antigravity-hands sidecar [--port <n>]         Start Antigravity.app Live Console sidecar
  antigravity-hands install [--workspace | --scope global|workspace] [--no-download]
                                                 Install as Antigravity plugin
  antigravity-hands uninstall [--workspace | --scope global|workspace]
                                                 Remove Antigravity plugin
  antigravity-hands doctor                       Verify driver & OS permissions
  antigravity-hands hook <stop|post-tool-use>    Run Antigravity lifecycle hook
  antigravity-hands --version                    Show version
`);
}

function parseScope(args: string[]): InstallScope {
  if (args.includes("--workspace")) {
    return "workspace";
  }
  const idx = args.indexOf("--scope");
  if (idx !== -1 && args[idx + 1] === "workspace") {
    return "workspace";
  }
  return "global";
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "-v" || cmd === "--version") {
    console.log(SERVER_VERSION);
    return;
  }

  if (cmd === "mcp") {
    const driver = new StdioDriverClient();
    const server = new HandsMcpServer(driver);
    const transport = new McpStdioTransport(
      process.stdin,
      process.stdout,
      (req) => server.handleRequest(req)
    );

    let shuttingDown = false;
    const shutdown = async (waitForPending: boolean) => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (waitForPending) {
        await transport.waitForIdle();
      }
      await driver.call("release_keys").catch(() => undefined);
      await driver.close();
      process.exit(0);
    };

    process.on("SIGINT", () => void shutdown(false));
    process.on("SIGTERM", () => void shutdown(false));
    process.stdin.on("end", () => void shutdown(true));
    transport.start();
    return;
  }

  if (cmd === "sidecar") {
    const portIdx = args.indexOf("--port");
    const portVal =
      portIdx !== -1 && args[portIdx + 1]
        ? Number.parseInt(args[portIdx + 1]!, 10)
        : undefined;
    await runSidecarCli({
      port: Number.isFinite(portVal) ? portVal : undefined,
    });
    return;
  }

  if (cmd === "install") {
    const scope = parseScope(args.slice(1));
    const allowDownload = !args.includes("--no-download");
    const res = await installPlugin({ scope, allowDownload });
    console.log(`Installed Antigravity plugin (${scope}) at:\n  ${res.targetDir}`);
    if (res.driverPath) {
      console.log(`Native driver (${res.driverSource}):\n  ${res.driverPath}`);
      console.log("\nRun `npx -y antigravity-hands doctor` to verify permissions, then restart Antigravity / agy.");
    } else {
      console.log("\nWarning: Native platform driver binary could not be resolved.");
      if (res.downloadError) console.log(`Download error: ${res.downloadError}`);
      console.log("Build your platform driver locally (e.g. `npm run build:macos`) or check GitHub Releases.");
    }
    return;
  }

  if (cmd === "uninstall") {
    const scope = parseScope(args.slice(1));
    const res = uninstallPlugin({ scope });
    console.log(
      res.removed
        ? `Removed Antigravity plugin from ${res.targetDir}`
        : `Plugin was not installed at ${res.targetDir}`
    );
    return;
  }

  if (cmd === "doctor") {
    const code = await runDoctor();
    process.exitCode = code;
    return;
  }

  if (cmd === "hook") {
    const eventName = args[1] ?? "stop";
    await runHook(eventName);
    return;
  }

  console.error(`Unknown command: ${cmd}\n`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
