import crypto from "node:crypto";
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

function quoteShellArg(arg: string): string {
  if (process.platform === "win32") {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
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
  const targetDir = path.resolve(getPluginTargetDir(options.scope, options.cwd));
  const resolvedPkgRoot = path.resolve(PACKAGE_ROOT);
  if (
    resolvedPkgRoot === targetDir ||
    resolvedPkgRoot.startsWith(targetDir + path.sep)
  ) {
    throw new Error(
      `Refusing to reinstall into "${targetDir}" from inside its own runtime (${resolvedPkgRoot}). Run from the source repo or \`npx -y antigravity-hands install\`.`
    );
  }
  if (!fs.existsSync(sourcePluginDir)) {
    throw new Error(`Plugin source directory missing: ${sourcePluginDir}`);
  }

  const finalCliEntry = path.join(targetDir, "runtime", "dist", "cli.js");
  const finalBinDir = path.join(targetDir, "runtime", "bin");
  const nodeExec = process.execPath;

  const parentDir = path.dirname(targetDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const stagingDir = path.join(parentDir, `.antigravity-hands.staging-${suffix}`);
  const backupDir = path.join(parentDir, `.antigravity-hands.backup-${suffix}`);

  const stagingRuntimeDir = path.join(stagingDir, "runtime");
  const stagingDistDir = path.join(stagingRuntimeDir, "dist");
  const stagingBinDir = path.join(stagingRuntimeDir, "bin");

  let driverPath: string | null = null;
  let driverSource: "local" | "downloaded" | "missing" = "missing";
  let downloadError: string | undefined;

  try {
    fs.cpSync(sourcePluginDir, stagingDir, { recursive: true });

    // Copy compiled JS runtime into plugin/runtime/ (skip .js.map files) so `npx antigravity-hands install`
    // remains 100% self-contained even after npm cleans ephemeral npx temp caches.
    fs.mkdirSync(stagingRuntimeDir, { recursive: true });
    fs.cpSync(path.join(PACKAGE_ROOT, "dist"), stagingDistDir, {
      recursive: true,
      filter: (src) => !src.endsWith(".map"),
    });
    fs.copyFileSync(
      path.join(PACKAGE_ROOT, "package.json"),
      path.join(stagingRuntimeDir, "package.json")
    );

    // Resolve local native driver, download verified prebuilt binary, or preserve existing installed driver
    const located = locateDriverBinary();
    const existingInstalledBin = path.join(finalBinDir, located.binaryName);

    if (located.resolvedPath) {
      const stagedBin = path.join(stagingBinDir, located.binaryName);
      installExecutableFile(fs.readFileSync(located.resolvedPath), stagedBin);
      driverPath = path.join(finalBinDir, located.binaryName);
      driverSource = "local";
    } else if (options.allowDownload !== false) {
      try {
        await downloadPrebuiltDriver({ destDir: stagingBinDir });
        driverPath = path.join(finalBinDir, located.binaryName);
        driverSource = "downloaded";
      } catch (err) {
        downloadError = err instanceof Error ? err.message : String(err);
        if (fs.existsSync(existingInstalledBin)) {
          const stagedBin = path.join(stagingBinDir, located.binaryName);
          installExecutableFile(fs.readFileSync(existingInstalledBin), stagedBin);
          driverPath = existingInstalledBin;
          driverSource = "local";
        }
      }
    } else if (fs.existsSync(existingInstalledBin)) {
      const stagedBin = path.join(stagingBinDir, located.binaryName);
      installExecutableFile(fs.readFileSync(existingInstalledBin), stagedBin);
      driverPath = existingInstalledBin;
      driverSource = "local";
    }

    // Use concise MCP key "cua" so Antigravity namespaces tools cleanly as antigravity-hands_cua/hands_*
    const mcpConfig = {
      mcpServers: {
        cua: {
          command: nodeExec,
          args: [finalCliEntry, "mcp"],
        },
      },
    };
    fs.writeFileSync(
      path.join(stagingDir, "mcp_config.json"),
      JSON.stringify(mcpConfig, null, 2) + "\n",
      "utf8"
    );

    const hooksConfig = {
      "antigravity-hands-cleanup": {
        Stop: [
          {
            type: "command",
            command: `${quoteShellArg(nodeExec)} ${quoteShellArg(finalCliEntry)} hook stop`,
            timeout: 5,
          },
        ],
      },
    };
    fs.writeFileSync(
      path.join(stagingDir, "hooks.json"),
      JSON.stringify(hooksConfig, null, 2) + "\n",
      "utf8"
    );

    // Wire Antigravity Desktop App native sidecar (Hands Live Console) with resolved Node + runtime CLI path
    const sidecarDir = path.join(stagingDir, "sidecars", "hands_console");
    fs.mkdirSync(sidecarDir, { recursive: true });
    const sidecarConfig = {
      command: nodeExec,
      args: [finalCliEntry, "sidecar"],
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

    // Atomic swap with rollback so a failed download/copy never destroys an existing working plugin
    const hadExisting = fs.existsSync(targetDir);
    if (hadExisting) {
      fs.renameSync(targetDir, backupDir);
    }
    try {
      fs.renameSync(stagingDir, targetDir);
    } catch (swapErr) {
      if (hadExisting && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
        try {
          fs.renameSync(backupDir, targetDir);
        } catch {
          // ignore rollback error
        }
      }
      throw swapErr;
    }
    if (hadExisting && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } finally {
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  return {
    targetDir,
    cliEntry: finalCliEntry,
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
  const globalSidecarManifest = path.join(globalDir, "sidecars", "hands_console", "sidecar.json");
  const workspaceSidecarManifest = path.join(workspaceDir, "sidecars", "hands_console", "sidecar.json");
  const sidecarStatus = fs.existsSync(globalSidecarManifest)
    ? "Hands Live Console (enabled, global)"
    : fs.existsSync(workspaceSidecarManifest)
      ? "Hands Live Console (enabled, workspace)"
      : "not installed";
  console.log(`Global plugin:    ${fs.existsSync(globalDir) ? `installed (${globalDir})` : "not installed"}`);
  console.log(`Workspace plugin: ${fs.existsSync(workspaceDir) ? `installed (${workspaceDir})` : "not installed"}`);
  console.log(`App Sidecar:      ${sidecarStatus}`);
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
