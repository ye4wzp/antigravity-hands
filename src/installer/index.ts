import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PACKAGE_ROOT, locateDriverBinary } from "../driver/locator.js";
import { StdioDriverClient } from "../driver/client.js";
import type { DriverHealth } from "../types.js";

export type InstallScope = "global" | "workspace";

export function getPluginTargetDir(scope: InstallScope, cwd = process.cwd()): string {
  if (scope === "workspace") {
    return path.join(cwd, ".agents", "plugins", "antigravity-hands");
  }
  return path.join(os.homedir(), ".gemini", "config", "plugins", "antigravity-hands");
}

export function installPlugin(options: { scope: InstallScope; cwd?: string }): {
  targetDir: string;
  cliEntry: string;
  driverFound: boolean;
} {
  const sourcePluginDir = path.join(PACKAGE_ROOT, "plugin");
  const targetDir = getPluginTargetDir(options.scope, options.cwd);
  const cliEntry = path.join(PACKAGE_ROOT, "dist", "cli.js");
  const nodeExec = process.execPath;

  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.cpSync(sourcePluginDir, targetDir, { recursive: true });

  // Use concise MCP key "cua" so Antigravity namespaces tools cleanly as antigravity-hands_cua/hands_*
  const mcpConfig = {
    mcpServers: {
      cua: {
        command: nodeExec,
        args: [cliEntry, "mcp"],
      },
    },
  };
  fs.writeFileSync(
    path.join(targetDir, "mcp_config.json"),
    JSON.stringify(mcpConfig, null, 2) + "\n",
    "utf8"
  );

  const hooksConfig = {
    "antigravity-hands-cleanup": {
      Stop: [
        {
          type: "command",
          command: `"${nodeExec}" "${cliEntry}" hook stop`,
          timeout: 5,
        },
      ],
    },
  };
  fs.writeFileSync(
    path.join(targetDir, "hooks.json"),
    JSON.stringify(hooksConfig, null, 2) + "\n",
    "utf8"
  );

  const driver = locateDriverBinary();
  return {
    targetDir,
    cliEntry,
    driverFound: driver.resolvedPath !== null,
  };
}

export function uninstallPlugin(options: { scope: InstallScope; cwd?: string }): {
  targetDir: string;
  removed: boolean;
} {
  const targetDir = getPluginTargetDir(options.scope, options.cwd);
  if (!fs.existsSync(targetDir)) {
    return { targetDir, removed: false };
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
  return { targetDir, removed: true };
}

export async function runDoctor(): Promise<number> {
  const driverLoc = locateDriverBinary();
  const globalDir = getPluginTargetDir("global");
  const workspaceDir = getPluginTargetDir("workspace");

  console.log("Antigravity Hands — Doctor\n");
  console.log(`Node.js:          ${process.version} (${process.platform}/${process.arch})`);
  console.log(`Package root:     ${PACKAGE_ROOT}`);
  console.log(`Global plugin:    ${fs.existsSync(globalDir) ? `installed (${globalDir})` : "not installed"}`);
  console.log(`Workspace plugin: ${fs.existsSync(workspaceDir) ? `installed (${workspaceDir})` : "not installed"}`);
  console.log(
    `Native driver:    ${driverLoc.resolvedPath ?? `MISSING (${driverLoc.binaryName})`}`
  );

  if (!driverLoc.resolvedPath) {
    console.log(`\nNext step: ${driverLoc.buildHint}`);
    return 1;
  }

  const client = new StdioDriverClient({ defaultTimeoutMs: 5000 });
  try {
    const health = await client.call<DriverHealth>("health");
    console.log(`Driver version:   ${health.driver} v${health.version} (OS ${health.os_version})`);
    console.log(`Capabilities:     ${health.capabilities.join(", ")}`);
    console.log(`Accessibility:    ${health.permissions.accessibility ? "GRANTED" : "MISSING"}`);
    console.log(`Screen Recording: ${health.permissions.screen_recording ? "GRANTED" : "MISSING"}`);
    console.log(`Emergency Stop:   ${health.emergency_stopped ? "ACTIVE (call reset_stop)" : "clear"}`);

    if (!health.permissions.accessibility || !health.permissions.screen_recording) {
      if (process.platform === "darwin") {
        console.log("\nGrant permissions in System Settings -> Privacy & Security:");
        if (!health.permissions.accessibility) {
          console.log("  - Accessibility: enable Terminal / Antigravity");
        }
        if (!health.permissions.screen_recording) {
          console.log("  - Screen & System Audio Recording: enable Terminal / Antigravity");
        }
        console.log("Then fully quit and reopen Terminal / Antigravity.");
      }
      return 2;
    }
    console.log("\nAll checks passed.");
    return 0;
  } catch (err) {
    console.error(`\nDriver health check failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    await client.close();
  }
}
