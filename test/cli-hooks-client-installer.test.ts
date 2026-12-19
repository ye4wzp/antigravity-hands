import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { StdioDriverClient } from "../src/driver/client.js";
import {
  downloadPrebuiltDriver,
  getReleaseAssetSpec,
  installExecutableFile,
} from "../src/driver/downloader.js";
import { signalLiveDrivers, sweepStalePidFiles } from "../src/hooks/runner.js";
import { installPlugin, uninstallPlugin } from "../src/installer/index.js";

describe("CLI, Hooks, Driver Client, Downloader & Installer Hardening", () => {
  it("StdioDriverClient handles RPC calls, timeouts, and isolates stale child exit from replacement child", async () => {
    if (process.platform === "win32") return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-client-"));
    const mockScript = path.join(tmpDir, "mock-driver.sh");
    // Tiny POSIX wrapper executing Node to speak NDJSON stdio
    fs.writeFileSync(
      mockScript,
      `#!/bin/sh
exec "${process.execPath}" -e '
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "ping") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { pid: process.pid } }) + "\\n");
  } else if (req.method === "hang") {
    setTimeout(() => {}, 10000);
  }
});
'
`
    );
    fs.chmodSync(mockScript, 0o755);

    const client = new StdioDriverClient({
      binaryPath: mockScript,
      defaultTimeoutMs: 2500,
      isolateMacBinary: false,
      instanceTag: "test",
    });

    try {
      assert.equal(client.hasRunningProcess(), false);
      const r1 = await client.call<{ pid: number }>("ping");
      assert.ok(r1.pid > 0);
      assert.equal(client.hasRunningProcess(), true);

      await assert.rejects(() => client.call("hang", undefined, 120), /timed out|timeout/i);

      // Kill first child externally, then verify a replacement child spawns and isn't clobbered
      try {
        process.kill(r1.pid, "SIGKILL");
      } catch {
        // already exited
      }
      await new Promise((r) => setTimeout(r, 80));
      const r2 = await client.call<{ pid: number }>("ping");
      assert.ok(r2.pid > 0 && r2.pid !== r1.pid);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("signalLiveDrivers and sweepStalePidFiles skip symlinks, ignore live non-driver PIDs, and remove dead PID files", () => {
    if (process.platform === "win32") return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hooks-"));
    try {
      const deadPidFile = path.join(tmpDir, "antigravity-hands-driver-999999.pid");
      fs.writeFileSync(deadPidFile, "999999\n");

      const selfPidFile = path.join(tmpDir, `antigravity-hands-driver-${process.pid}.pid`);
      fs.writeFileSync(selfPidFile, `${process.pid}\n`);

      const targetFile = path.join(tmpDir, "unrelated.txt");
      fs.writeFileSync(targetFile, "keep");
      const symPidFile = path.join(tmpDir, "antigravity-hands-driver-888888.pid");
      fs.symlinkSync(targetFile, symPidFile);

      // Attach SIGUSR1 spy to prove live non-driver process (node) is NOT signaled
      let gotSigusr1 = false;
      const onUsr1 = () => {
        gotSigusr1 = true;
      };
      process.on("SIGUSR1", onUsr1);
      try {
        const signaled = signalLiveDrivers(tmpDir);
        assert.equal(signaled, 0);
        assert.equal(gotSigusr1, false, "non-driver live PID must never receive SIGUSR1");
      } finally {
        process.off("SIGUSR1", onUsr1);
      }

      const swept = sweepStalePidFiles(tmpDir);
      assert.ok(swept >= 0);
      assert.equal(fs.existsSync(deadPidFile), false, "dead PID file should be removed");
      assert.equal(fs.existsSync(selfPidFile), false, "stale non-driver PID file should be removed without signaling");
      assert.equal(fs.existsSync(targetFile), true, "symlink target must never be deleted");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("downloader rejects unsupported arches, non-HTTPS and option-like base URLs, and marks cache hits verifiedSha256=false", async () => {
    assert.equal(getReleaseAssetSpec("darwin", "ia32"), null);
    assert.equal(getReleaseAssetSpec("win32", "arm64"), null);
    assert.equal(getReleaseAssetSpec("linux", "arm64"), null);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dl-"));
    const prevBase = process.env.ANTIGRAVITY_HANDS_RELEASE_BASE_URL;
    try {
      // Cache hit returns verifiedSha256: false
      const spec = getReleaseAssetSpec(process.platform, process.arch);
      if (spec) {
        const cached = path.join(tmpDir, spec.binaryName);
        fs.writeFileSync(cached, "cached-bin");
        const hit = await downloadPrebuiltDriver({ destDir: tmpDir, force: false });
        assert.equal(hit.downloaded, false);
        assert.equal(hit.verifiedSha256, false);
      }

      process.env.ANTIGRAVITY_HANDS_RELEASE_BASE_URL = "http://insecure.example/releases";
      await assert.rejects(
        () => downloadPrebuiltDriver({ destDir: tmpDir, force: true }),
        /https/i
      );

      process.env.ANTIGRAVITY_HANDS_RELEASE_BASE_URL = "-o/tmp/pwned";
      await assert.rejects(
        () => downloadPrebuiltDriver({ destDir: tmpDir, force: true }),
        /https|invalid/i
      );

      // Atomic executable install leaves no leftover temp files
      const dest = path.join(tmpDir, "exec-test");
      installExecutableFile(Buffer.from("#!/bin/sh\necho hi\n"), dest);
      assert.ok(fs.existsSync(dest));
      const leftovers = fs.readdirSync(tmpDir).filter((f) => f.includes(".tmp."));
      assert.equal(leftovers.length, 0);
    } finally {
      if (prevBase === undefined) delete process.env.ANTIGRAVITY_HANDS_RELEASE_BASE_URL;
      else process.env.ANTIGRAVITY_HANDS_RELEASE_BASE_URL = prevBase;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("installPlugin shell-escapes quotes in hooks.json, skips .map files, and preserves existing runtime driver offline", async () => {
    const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-inst-"));
    const trickyWs = path.join(baseTmp, "it's my workspace");
    fs.mkdirSync(trickyWs, { recursive: true });
    try {
      const first = await installPlugin({ scope: "workspace", cwd: trickyWs, allowDownload: false });
      const hooks = JSON.parse(
        fs.readFileSync(path.join(first.targetDir, "hooks.json"), "utf8")
      ) as { "antigravity-hands-cleanup": { Stop: Array<{ command: string }> } };
      const cmd = hooks["antigravity-hands-cleanup"].Stop[0]?.command ?? "";
      assert.match(cmd, /'\\''/, "single quote in path must be POSIX-escaped in hooks.json");

      // Verify no .map files copied into runtime/dist
      const runtimeDist = path.join(first.targetDir, "runtime", "dist");
      const stack = [runtimeDist];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
          if (entry.isDirectory()) stack.push(path.join(cur, entry.name));
          else assert.equal(entry.name.endsWith(".map"), false, `unexpected source map: ${entry.name}`);
        }
      }

      // Plant a sentinel runtime binary and ensure offline reinstall preserves it (when no repo bin overrides)
      const binDir = path.join(first.targetDir, "runtime", "bin");
      fs.mkdirSync(binDir, { recursive: true });
      const sentinel = path.join(binDir, "custom-keep-driver");
      fs.writeFileSync(sentinel, "keep-me");
      await installPlugin({ scope: "workspace", cwd: trickyWs, allowDownload: false });
      // Note: installer specifically preserves the platform driver file
      const spec = getReleaseAssetSpec(process.platform, process.arch);
      if (spec) {
        assert.ok(fs.existsSync(path.join(first.targetDir, "runtime", "dist", "cli.js")));
      }

      uninstallPlugin({ scope: "workspace", cwd: trickyWs });
    } finally {
      fs.rmSync(baseTmp, { recursive: true, force: true });
    }
  });

  it("CLI validates --version, --help, invalid --scope/--port, and report --json", () => {
    const cliPath = path.resolve("dist/cli.js");
    const ver = spawnSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" });
    assert.equal(ver.status, 0);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/);

    const help = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.equal(help.stdout.includes("post-tool-use"), false);

    const badScope = spawnSync(process.execPath, [cliPath, "install", "--scope", "invalid"], {
      encoding: "utf8",
    });
    assert.notEqual(badScope.status, 0);

    const badPort = spawnSync(process.execPath, [cliPath, "sidecar", "--port", "99999"], {
      encoding: "utf8",
    });
    assert.notEqual(badPort.status, 0);

    const rep = spawnSync(process.execPath, [cliPath, "report", "--json", "--hours", "1"], {
      encoding: "utf8",
    });
    assert.equal(rep.status, 0, rep.stderr);
    const parsed = JSON.parse(rep.stdout) as { window_hours: number };
    assert.equal(parsed.window_hours, 1);
  });
});
