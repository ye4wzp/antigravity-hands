import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(__dirname, "..", "..");

export interface DriverLocation {
  platform: NodeJS.Platform;
  arch: string;
  binaryName: string;
  resolvedPath: string | null;
  searchedPaths: string[];
  buildHint: string;
}

export function locateDriverBinary(): DriverLocation {
  const platform = process.platform;
  const arch = process.arch;

  let binaryName: string;
  let devCandidates: string[];
  let buildHint: string;

  if (platform === "darwin") {
    binaryName = "antigravity-hands-driver-macos";
    devCandidates = [
      path.join(PACKAGE_ROOT, "bin", binaryName),
      path.join(PACKAGE_ROOT, "bin", `${binaryName}-${arch}`),
      path.join(PACKAGE_ROOT, "drivers", "macos", ".build", "release", binaryName),
      path.join(PACKAGE_ROOT, "drivers", "macos", ".build", "debug", binaryName),
    ];
    buildHint = "Run `npm run build:macos` inside the antigravity-hands repository (requires Swift 5.10+).";
  } else if (platform === "win32") {
    binaryName = "antigravity-hands-driver-windows.exe";
    devCandidates = [
      path.join(PACKAGE_ROOT, "bin", binaryName),
      path.join(PACKAGE_ROOT, "bin", `antigravity-hands-driver-windows-${arch}.exe`),
      path.join(PACKAGE_ROOT, "drivers", "windows", "bin", "Release", "net8.0-windows10.0.19041.0", `win-${arch}`, "publish", binaryName),
      path.join(PACKAGE_ROOT, "drivers", "windows", "bin", "Release", "net8.0-windows10.0.19041.0", binaryName),
    ];
    buildHint = "Run `cd drivers/windows && dotnet publish -c Release -r win-x64` (.NET 8 SDK required).";
  } else {
    binaryName = "antigravity-hands-driver-linux";
    devCandidates = [
      path.join(PACKAGE_ROOT, "bin", binaryName),
      path.join(PACKAGE_ROOT, "bin", `${binaryName}-${arch}`),
      path.join(PACKAGE_ROOT, "drivers", "linux", "target", "release", binaryName),
      path.join(PACKAGE_ROOT, "drivers", "linux", "target", "debug", binaryName),
    ];
    buildHint = "Run `cd drivers/linux && cargo build --release` (Rust toolchain required).";
  }

  const searchedPaths: string[] = [];
  const envOverride = process.env.ANTIGRAVITY_HANDS_DRIVER;
  if (envOverride) {
    searchedPaths.push(envOverride);
    if (isExecutable(envOverride)) {
      return { platform, arch, binaryName, resolvedPath: envOverride, searchedPaths, buildHint };
    }
  }

  for (const candidate of devCandidates) {
    searchedPaths.push(candidate);
    if (isExecutable(candidate)) {
      return { platform, arch, binaryName, resolvedPath: candidate, searchedPaths, buildHint };
    }
  }

  return { platform, arch, binaryName, resolvedPath: null, searchedPaths, buildHint };
}

function isExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
