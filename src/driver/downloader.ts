import crypto from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getPackageVersion, locateDriverBinary } from "./locator.js";

export const GITHUB_REPO = "ye4wzp/antigravity-hands";

export interface DriverAssetSpec {
  assetName: string;
  binaryName: string;
}

export function getReleaseAssetSpec(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): DriverAssetSpec | null {
  if (platform === "darwin") {
    const assetName =
      arch === "x64"
        ? "antigravity-hands-driver-macos-x64"
        : "antigravity-hands-driver-macos-arm64";
    return { assetName, binaryName: "antigravity-hands-driver-macos" };
  }
  if (platform === "win32") {
    return {
      assetName: "antigravity-hands-driver-windows.exe",
      binaryName: "antigravity-hands-driver-windows.exe",
    };
  }
  if (platform === "linux") {
    if (arch !== "x64") return null;
    return {
      assetName: "antigravity-hands-driver-linux-x64",
      binaryName: "antigravity-hands-driver-linux",
    };
  }
  return null;
}

export function getUserDriverCacheDir(version = getPackageVersion()): string {
  return path.join(os.homedir(), ".gemini", "antigravity-hands", "bin", `v${version}`);
}

export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (match) {
      map.set(path.basename(match[2]!.trim()), match[1]!.toLowerCase());
    }
  }
  return map;
}

export function verifyBufferSha256(
  data: Buffer,
  expectedHex: string,
  assetName: string
): void {
  const actual = crypto.createHash("sha256").update(data).digest("hex").toLowerCase();
  if (actual !== expectedHex.toLowerCase()) {
    throw new Error(
      `SHA-256 checksum mismatch for ${assetName}: expected ${expectedHex}, got ${actual}`
    );
  }
}

export function installExecutableFile(sourceBuffer: Buffer, destPath: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  // Unlink existing file first so macOS Apple Silicon gets a fresh inode (prevents cached-signature SIGKILL)
  fs.rmSync(destPath, { force: true });
  const tmpPath = `${destPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, sourceBuffer);
  if (process.platform !== "win32") {
    fs.chmodSync(tmpPath, 0o755);
  }
  fs.renameSync(tmpPath, destPath);

  if (process.platform === "darwin") {
    try {
      execFileSync("codesign", ["--force", "--sign", "-", destPath], {
        stdio: "ignore",
      });
    } catch {
      // Best effort: Xcode CLT may not be installed on pure user Macs
    }
  }
}

async function fetchUrlBuffer(url: string): Promise<Buffer> {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    return Buffer.from(await res.arrayBuffer());
  } catch (fetchErr) {
    // Fallback to system `curl`, which natively honors HTTPS_PROXY / ALL_PROXY / macOS system proxy
    return new Promise<Buffer>((resolve, reject) => {
      const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
      execFile(
        curlBin,
        ["-fsSL", "--connect-timeout", "15", "--max-time", "120", url],
        { encoding: "buffer", maxBuffer: 250 * 1024 * 1024 },
        (curlErr, stdout) => {
          if (curlErr || !stdout || stdout.length === 0) {
            const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
            const curlMsg = curlErr instanceof Error ? curlErr.message : String(curlErr ?? "empty");
            reject(new Error(`Download failed for ${url} (fetch: ${msg}; curl: ${curlMsg})`));
            return;
          }
          resolve(stdout);
        }
      );
    });
  }
}

export async function downloadPrebuiltDriver(options?: {
  version?: string;
  destDir?: string;
  force?: boolean;
  repo?: string;
}): Promise<{
  binaryPath: string;
  downloaded: boolean;
  verifiedSha256: boolean;
  assetName: string;
}> {
  const version = options?.version ?? getPackageVersion();
  const repo = options?.repo ?? GITHUB_REPO;
  const spec = getReleaseAssetSpec();

  if (!spec) {
    throw new Error(
      `No prebuilt driver available for ${process.platform}/${process.arch}. Build from source instead.`
    );
  }

  const destDir = options?.destDir ?? getUserDriverCacheDir(version);
  const destPath = path.join(destDir, spec.binaryName);

  if (!options?.force && fs.existsSync(destPath)) {
    return {
      binaryPath: destPath,
      downloaded: false,
      verifiedSha256: true,
      assetName: spec.assetName,
    };
  }

  const customBase = process.env.ANTIGRAVITY_HANDS_RELEASE_BASE_URL?.trim().replace(/\/+$/, "");
  const baseUrl = customBase || `https://github.com/${repo}/releases/download/v${version}`;
  const assetUrl = `${baseUrl}/${spec.assetName}`;
  const sumsUrl = `${baseUrl}/SHA256SUMS.txt`;

  const [binaryBuf, sumsBuf] = await Promise.all([
    fetchUrlBuffer(assetUrl),
    fetchUrlBuffer(sumsUrl),
  ]);

  const sumsText = sumsBuf.toString("utf8");
  const sums = parseSha256Sums(sumsText);
  const expected = sums.get(spec.assetName);
  if (!expected) {
    throw new Error(`SHA256SUMS.txt did not contain an entry for ${spec.assetName}.`);
  }
  verifyBufferSha256(binaryBuf, expected, spec.assetName);

  installExecutableFile(binaryBuf, destPath);
  return {
    binaryPath: destPath,
    downloaded: true,
    verifiedSha256: true,
    assetName: spec.assetName,
  };
}

export async function ensureDriverBinary(options?: {
  allowDownload?: boolean;
  destDir?: string;
}): Promise<{ binaryPath: string | null; source: "local" | "downloaded" | "missing"; error?: string }> {
  const existing = locateDriverBinary();
  if (existing.resolvedPath) {
    return { binaryPath: existing.resolvedPath, source: "local" };
  }

  if (options?.allowDownload === false) {
    return { binaryPath: null, source: "missing" };
  }

  try {
    const dl = await downloadPrebuiltDriver({ destDir: options?.destDir });
    return { binaryPath: dl.binaryPath, source: "downloaded" };
  } catch (err) {
    return {
      binaryPath: null,
      source: "missing",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
