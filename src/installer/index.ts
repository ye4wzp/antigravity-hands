import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PACKAGE_ROOT, locateDriverBinary } from "../driver/locator.js";
import {
  downloadPrebuiltDriver,
  installExecutableFile,
} from "../driver/downloader.js";
import {
  AuditLogger,
  formatAuditOneLiner,
  formatAuditReport,
} from "../diagnostics/audit.js";
import { StdioDriverClient } from "../driver/client.js";
import type { DriverHealth } from "../types.js";

export type InstallScope = "global" | "workspace";

export function getPluginTargetDir(scope: InstallScope, cwd = process.cwd()): string {
  if (scope === "workspace") {
    return path.join(cwd, ".agents", "plugins", "antigravity-hands");
  }
  return path.join(os.homedir(), ".gemini", "config", "plugins", "antigravity-hands");
}

export async function installPlugin(options: {
  scope: InstallScope;
  cwd?: string;
  allowDownload?: boolean;
}): Promise<{
  targetDir: string;
  cliEntry: string;
  driverPath: string | null;
  driverSource: "local" | "downloaded" | "missing";
  downloadError?: string;
}> {
  const sourcePluginDir = path.join(PACKAGE_ROOT, "plugin");
  const targetDir = getPluginTargetDir(options.scope, options.cwd);
  const runtimeDir = path.join(targetDir, "runtime");
  const runtimeDistDir = path.join(runtimeDir, "dist");
  const runtimeBinDir = path.join(runtimeDir, "bin");
  const cliEntry = path.join(runtimeDistDir, "cli.js");
  const nodeExec = process.execPath;

  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.cpSync(sourcePluginDir, targetDir, { recursive: true });

  // Copy compiled JS runtime into plugin/runtime/ so `npx antigravity-hands install`
  // remains 100% self-contained even after npm cleans ephemeral npx temp caches.
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.cpSync(path.join(PACKAGE_ROOT, "dist"), runtimeDistDir, { recursive: true });
  fs.copyFileSync(
    path.join(PACKAGE_ROOT, "package.json"),
    path.join(runtimeDir, "package.json")
  );

  // Resolve local native driver or auto-download verified prebuilt binary from GitHub Release
  const located = locateDriverBinary();
  let driverPath: string | null = null;
  let driverSource: "local" | "downloaded" | "missing" = "missing";
  let downloadError: string | undefined;

  if (located.resolvedPath) {
    const targetBin = path.join(runtimeBinDir, located.binaryName);
    const buf = fs.readFileSync(located.resolvedPath);
    installExecutableFile(buf, targetBin);
    driverPath = targetBin;
    driverSource = "local";
  } else if (options.allowDownload !== false) {
    try {
      const dl = await downloadPrebuiltDriver({ destDir: runtimeBinDir });
      driverPath = dl.binaryPath;
      driverSource = "downloaded";
    } catch (err) {
      downloadError = err instanceof Error ? err.message : String(err);
    }
  }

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

  // Wire Antigravity Desktop App native sidecar (Hands Live Console) with resolved Node + runtime CLI path
  const sidecarDir = path.join(targetDir, "sidecars", "hands_console");
  fs.mkdirSync(sidecarDir, { recursive: true });
  const sidecarConfig = {
    command: nodeExec,
    args: [cliEntry, "sidecar"],
    restart_policy: "always",
    display_name: "Hands Live Console",
    description:
      "Live Computer Use viewport, Set-of-Marks visual inspector, action timeline, window switcher, and one-click Emergency Stop for Antigravity Desktop App.",
    has_web_ui: true,
    ui_config: {
      display_name: "Hands Live Console",
      views: [
        {
          title: "Hands Live Console",
          path: "/ui.html",
          entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
        },
      ],
    },
  };
  fs.writeFileSync(
    path.join(sidecarDir, "sidecar.json"),
    JSON.stringify(sidecarConfig, null, 2) + "\n",
    "utf8"
  );

  return {
    targetDir,
    cliEntry,
    driverPath,
    driverSource,
    downloadError,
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

export async function runDoctor(options?: { showReport?: boolean }): Promise<number> {
  const driverLoc = locateDriverBinary();
  const globalDir = getPluginTargetDir("global");
  const workspaceDir = getPluginTargetDir("workspace");
  const globalRuntimeDriver = path.join(globalDir, "runtime", "bin", driverLoc.binaryName);
  const workspaceRuntimeDriver = path.join(workspaceDir, "runtime", "bin", driverLoc.binaryName);
  const effectiveDriver =
    driverLoc.resolvedPath ??
    (fs.existsSync(globalRuntimeDriver)
      ? globalRuntimeDriver
      : fs.existsSync(workspaceRuntimeDriver)
        ? workspaceRuntimeDriver
        : null);

  console.log("Antigravity Hands — Doctor\n");
  console.log(`Node.js:          ${process.version} (${process.platform}/${process.arch})`);
  console.log(`Package root:     ${PACKAGE_ROOT}`);
  const sidecarManifest = path.join(globalDir, "sidecars", "hands_console", "sidecar.json");
  console.log(`Global plugin:    ${fs.existsSync(globalDir) ? `installed (${globalDir})` : "not installed"}`);
  console.log(`Workspace plugin: ${fs.existsSync(workspaceDir) ? `installed (${workspaceDir})` : "not installed"}`);
  console.log(`App Sidecar:      ${fs.existsSync(sidecarManifest) ? "Hands Live Console (enabled)" : "not installed"}`);
  console.log(
    `Native driver:    ${effectiveDriver ?? `MISSING (${driverLoc.binaryName})`}`
  );

  if (!effectiveDriver) {
    console.log(`\nNext step: ${driverLoc.buildHint}`);
    return 1;
  }

  const client = new StdioDriverClient({
    binaryPath: effectiveDriver,
    defaultTimeoutMs: 5000,
    instanceTag: "doctor",
  });
  try {
    const health = await client.call<DriverHealth>("health");
    console.log(
      `Driver version:   ${health.driver} v${health.version} (OS ${health.os_version})${typeof health.rss_mb === "number" ? ` · RSS ${health.rss_mb} MB` : ""}`
    );
    console.log(`Capabilities:     ${health.capabilities.join(", ")}`);
    console.log(`Accessibility:    ${health.permissions.accessibility ? "GRANTED" : "MISSING"}`);
    console.log(`Screen Recording: ${health.permissions.screen_recording ? "GRANTED" : "MISSING"}`);
    console.log(`Emergency Stop:   ${health.emergency_stopped ? "ACTIVE (call reset_stop)" : "clear"}`);
    if (health.sck_circuit_open) {
      console.log("SCK Status:       CIRCUIT OPEN (temporarily falling back to CLI screencapture)");
    }

    const audit = new AuditLogger({ enabled: true });
    const summary = audit.summarize({ hours: 24 });
    console.log(`Recent 24h:       ${formatAuditOneLiner(summary).replace(/^recent_24h:\s*/i, "")}`);
    if (options?.showReport) {
      console.log("\n" + formatAuditReport(summary));
    }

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
