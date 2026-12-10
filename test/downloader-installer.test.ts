import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  getReleaseAssetSpec,
  parseSha256Sums,
  verifyBufferSha256,
} from "../src/driver/downloader.js";
import { prepareIsolatedMacBinary } from "../src/driver/client.js";
import { installPlugin, uninstallPlugin } from "../src/installer/index.js";

describe("Prebuilt Driver Downloader & Self-Contained Installer", () => {
  it("maps platform/arch to GitHub Release asset names", () => {
    assert.equal(getReleaseAssetSpec("darwin", "arm64")?.assetName, "antigravity-hands-driver-macos-arm64");
    assert.equal(getReleaseAssetSpec("darwin", "x64")?.assetName, "antigravity-hands-driver-macos-x64");
    assert.equal(getReleaseAssetSpec("win32", "x64")?.assetName, "antigravity-hands-driver-windows.exe");
    assert.equal(getReleaseAssetSpec("linux", "x64")?.assetName, "antigravity-hands-driver-linux-x64");
  });

  it("parses SHA256SUMS.txt and rejects corrupted binaries", () => {
    const buf = Buffer.from("hello-driver-binary");
    const goodHash = crypto.createHash("sha256").update(buf).digest("hex");
    const sums = parseSha256Sums(
      `${goodHash}  antigravity-hands-driver-macos-arm64\n` +
        `${"0".repeat(64)} *antigravity-hands-driver-linux-x64\n`
    );

    assert.equal(sums.get("antigravity-hands-driver-macos-arm64"), goodHash);
    assert.equal(sums.get("antigravity-hands-driver-linux-x64"), "0".repeat(64));

    assert.doesNotThrow(() =>
      verifyBufferSha256(buf, goodHash, "antigravity-hands-driver-macos-arm64")
    );
    assert.throws(
      () => verifyBufferSha256(buf, "f".repeat(64), "antigravity-hands-driver-macos-arm64"),
      /SHA-256 checksum mismatch/
    );
  });

  it("installs a self-contained workspace plugin with runtime/dist and clean mcp_config", async () => {
    const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hands-ws-"));
    try {
      const res = await installPlugin({
        scope: "workspace",
        cwd: tmpWorkspace,
        allowDownload: false,
      });

      assert.ok(fs.existsSync(path.join(res.targetDir, "plugin.json")));
      assert.ok(fs.existsSync(path.join(res.targetDir, "runtime", "dist", "cli.js")));
      assert.ok(fs.existsSync(path.join(res.targetDir, "runtime", "package.json")));
      assert.ok(fs.existsSync(path.join(res.targetDir, "sidecars", "hands_console", "sidecar.json")));

      const sidecarCfg = JSON.parse(
        fs.readFileSync(path.join(res.targetDir, "sidecars", "hands_console", "sidecar.json"), "utf8")
      ) as { args: string[]; has_web_ui: boolean };
      assert.equal(sidecarCfg.has_web_ui, true);
      assert.equal(sidecarCfg.args[0], path.join(res.targetDir, "runtime", "dist", "cli.js"));
      assert.equal(sidecarCfg.args[1], "sidecar");

      const mcpCfg = JSON.parse(
        fs.readFileSync(path.join(res.targetDir, "mcp_config.json"), "utf8")
      ) as { mcpServers: { cua?: { args: string[] } } };
      assert.ok(mcpCfg.mcpServers.cua);
      assert.equal(mcpCfg.mcpServers.cua?.args[0], path.join(res.targetDir, "runtime", "dist", "cli.js"));

      const un = uninstallPlugin({ scope: "workspace", cwd: tmpWorkspace });
      assert.equal(un.removed, true);
      assert.equal(fs.existsSync(res.targetDir), false);
    } finally {
      fs.rmSync(tmpWorkspace, { recursive: true, force: true });
    }
  });

  it("clones distinct isolated executable paths per driver client instance to avoid macOS replayd collisions", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iso-src-"));
    const srcBin = path.join(tmpDir, "antigravity-hands-driver-macos");
    const created: string[] = [];
    try {
      fs.writeFileSync(srcBin, Buffer.from("#!/bin/sh\necho ok\n"));
      fs.chmodSync(srcBin, 0o755);

      const mcpBin = prepareIsolatedMacBinary(srcBin, "mcp");
      const sidecarBin = prepareIsolatedMacBinary(srcBin, "sidecar");
      created.push(mcpBin, sidecarBin);

      assert.notEqual(mcpBin, srcBin);
      assert.notEqual(sidecarBin, srcBin);
      assert.notEqual(mcpBin, sidecarBin);
      assert.ok(fs.existsSync(mcpBin));
      assert.ok(fs.existsSync(sidecarBin));
      assert.equal(fs.readFileSync(mcpBin, "utf8"), fs.readFileSync(srcBin, "utf8"));
    } finally {
      for (const p of created) {
        fs.rmSync(p, { force: true });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
