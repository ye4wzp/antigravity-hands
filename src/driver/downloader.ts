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
    if (arch !== "x64" && arch !== "arm64") return null;
    const assetName =
      arch === "x64"
        ? "antigravity-hands-driver-macos-x64"
        : "antigravity-hands-driver-macos-arm64";
    return { assetName, binaryName: "antigravity-hands-driver-macos" };
  }
  if (platform === "win32") {
    if (arch !== "x64") return null;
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

const MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024;

export function installExecutableFile(sourceBuffer: Buffer, destPath: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${destPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, sourceBuffer, { mode: process.platform === "win32" ? 0o600 : 0o755 });
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, 0o755);
    }
    if (process.platform === "darwin") {
      try {
        execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", tmpPath], {
          stdio: "ignore",
        });
      } catch {
        // Best effort: Xcode CLT may not be installed on pure user Macs
      }
    }
    // Atomic rename creates a fresh directory entry/inode on POSIX without deleting destPath first
    fs.renameSync(tmpPath, destPath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
  }
}

function assertSafeHttpsUrl(rawUrl: string): string {
  if (!rawUrl || rawUrl.startsWith("-")) {
    throw new Error(`Invalid release download URL: ${rawUrl}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Malformed release download URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Release download URL must use https:// (got ${parsed.protocol})`);
  }
  return parsed.toString();
}

async function fetchUrlBuffer(rawUrl: string): Promise<Buffer> {
  const url = assertSafeHttpsUrl(rawUrl);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    if (res.url && !res.url.startsWith("https://")) {
      throw new Error(`Refused non-HTTPS redirect to ${res.url}`);
    }
    const contentLen = Number.parseInt(res.headers.get("content-length") ?? "0", 10);
    if (Number.isFinite(contentLen) && contentLen > MAX_DOWNLOAD_BYTES) {
      throw new Error(`Response exceeds ${MAX_DOWNLOAD_BYTES} bytes for ${url}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_DOWNLOAD_BYTES) {
      throw new Error(`Downloaded payload exceeds ${MAX_DOWNLOAD_BYTES} bytes for ${url}`);
    }
    return buf;
  } catch (fetchErr) {
    // Fallback to system `curl`, which natively honors HTTPS_PROXY / ALL_PROXY / macOS system proxy
    return new Promise<Buffer>((resolve, reject) => {
      const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
      execFile(
        curlBin,
        [
          "-fsSL",
          "--proto",
          "=https",
          "--proto-redir",
          "=https",
          "--max-filesize",
          String(MAX_DOWNLOAD_BYTES),
          "--connect-timeout",
          "15",
          "--max-time",
          "120",
          "--",
          url,
        ],
        { encoding: "buffer", maxBuffer: MAX_DOWNLOAD_BYTES },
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
      verifiedSha256: false,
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
