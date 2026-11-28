import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolvePackageRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "package.json"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, "..", "..");
}

export const PACKAGE_ROOT = resolvePackageRoot();

let cachedVersion: string | null = null;
export function getPackageVersion(): string {
  if (cachedVersion) return cachedVersion;
  try {
    const pkgPath = path.join(PACKAGE_ROOT, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    cachedVersion = pkg.version ?? "0.7.2";
  } catch {
    cachedVersion = "0.7.2";
  }
  return cachedVersion;
}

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
  const version = getPackageVersion();
  const userCacheDir = path.join(os.homedir(), ".gemini", "antigravity-hands", "bin", `v${version}`);

  let binaryName: string;
  let devCandidates: string[];
  let buildHint: string;

  if (platform === "darwin") {
    binaryName = "antigravity-hands-driver-macos";
    devCandidates = [
      path.join(PACKAGE_ROOT, "bin", binaryName),
      path.join(PACKAGE_ROOT, "bin", `${binaryName}-${arch}`),
      path.join(userCacheDir, binaryName),
      path.join(PACKAGE_ROOT, "drivers", "macos", ".build", "release", binaryName),
      path.join(PACKAGE_ROOT, "drivers", "macos", ".build", "debug", binaryName),
    ];
    buildHint =
      "Run `npx -y antigravity-hands install` to auto-download the prebuilt macOS driver, or `npm run build:macos` from source.";
  } else if (platform === "win32") {
    binaryName = "antigravity-hands-driver-windows.exe";
    devCandidates = [
      path.join(PACKAGE_ROOT, "bin", binaryName),
      path.join(PACKAGE_ROOT, "bin", `antigravity-hands-driver-windows-${arch}.exe`),
      path.join(userCacheDir, binaryName),
      path.join(PACKAGE_ROOT, "drivers", "windows", "bin", "Release", "net8.0-windows10.0.19041.0", `win-${arch}`, "publish", binaryName),
      path.join(PACKAGE_ROOT, "drivers", "windows", "bin", "Release", "net8.0-windows10.0.19041.0", binaryName),
    ];
    buildHint =
      "Run `npx -y antigravity-hands install` to auto-download the prebuilt Windows driver, or `cd drivers/windows && dotnet publish -c Release -r win-x64`.";
  } else {
    binaryName = "antigravity-hands-driver-linux";
    devCandidates = [
      path.join(PACKAGE_ROOT, "bin", binaryName),
      path.join(PACKAGE_ROOT, "bin", `${binaryName}-${arch}`),
      path.join(userCacheDir, binaryName),
      path.join(PACKAGE_ROOT, "drivers", "linux", "target", "release", binaryName),
      path.join(PACKAGE_ROOT, "drivers", "linux", "target", "debug", binaryName),
    ];
    buildHint =
      "Run `npx -y antigravity-hands install` to auto-download the prebuilt Linux driver, or `cd drivers/linux && cargo build --release`.";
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
