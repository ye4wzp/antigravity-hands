import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadSafetyConfig, SafetyPolicyEngine } from "../src/safety/policy.js";
import type { AxNode, AxSnapshotResult } from "../src/types.js";

function makeNode(overrides: Partial<AxNode> = {}): AxNode {
  return {
    ref: "@e1",
    role: "AXButton",
    label: "OK",
    value: null,
    enabled: true,
    focused: false,
    is_secure: false,
    bounds: { x: 10, y: 10, width: 80, height: 30 },
    actions: ["AXPress"],
    path: [0, 1],
    ...overrides,
  };
}

describe("SafetyPolicyEngine", () => {
  const policy = new SafetyPolicyEngine();

  it("blocks credential manager apps by default", () => {
    assert.equal(policy.checkApp("1Password").allowed, false);
    assert.equal(policy.checkApp("钥匙串访问").allowed, false);
    assert.equal(policy.checkApp("Notes").allowed, true);
  });

  it("honors explicit allowedApps override", () => {
    const custom = new SafetyPolicyEngine({ allowedApps: ["1Password"] });
    assert.equal(custom.checkApp("1Password").allowed, true);
  });

  it("refuses secure/password fields and redacts values in snapshots", () => {
    const secureNode = makeNode({
      role: "AXSecureTextField",
      label: "Password",
      value: "super-secret",
      is_secure: true,
    });
    const verdict = policy.checkElement(secureNode, { isWrite: true });
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.code, "secure_field_refused");

    const snap: AxSnapshotResult = {
      app: "Demo",
      pid: 1,
      window_title: "Login",
      nodes: [secureNode, makeNode({ ref: "@e2", label: "Username", value: "alice" })],
      truncated: false,
    };
    const sanitized = policy.sanitizeSnapshot(snap);
    assert.equal(sanitized.nodes[0]?.value, null);
    assert.equal(sanitized.nodes[1]?.value, "alice");
  });

  it("blocks destructive English and Chinese button labels unless explicitly confirmed", () => {
    const sendBtn = makeNode({ role: "AXButton", label: "Send" });
    const cnPayBtn = makeNode({ role: "AXButton", label: "确认支付 ¥99" });
    const safeBtn = makeNode({ role: "AXButton", label: "Save Draft" });

    assert.equal(policy.checkElement(sendBtn).allowed, false);
    assert.equal(policy.checkElement(cnPayBtn).allowed, false);
    assert.equal(policy.checkElement(safeBtn).allowed, true);
    assert.equal(policy.checkElement(sendBtn, { allowDestructive: true }).allowed, true);
  });

  it("blocks versioned credential app prefixes, bundle IDs, underscore destructive tokens, pressable AXGroups, and validates config JSON", () => {
    assert.equal(policy.checkApp("1Password 7").allowed, false);
    assert.equal(policy.checkApp("Bitwarden Desktop").allowed, false);
    assert.equal(policy.checkApp("com.1password.1password").allowed, false);
    assert.equal(policy.checkApp("Microsoft Word").allowed, true);

    assert.equal(policy.checkElement(makeNode({ label: "delete_all" })).allowed, false);
    assert.equal(policy.checkElement(makeNode({ label: "information" })).allowed, true);
    assert.equal(
      policy.checkElement(makeNode({ role: "AXGroup", label: "Delete Item", actions: ["AXPress"] }))
        .allowed,
      false
    );

    const cfgClone = policy.getConfig();
    cfgClone.blockedApps.push("FakeInjectedApp");
    assert.equal(policy.checkApp("FakeInjectedApp").allowed, true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pol-"));
    try {
      const badJson = path.join(tmpDir, "bad.json");
      fs.writeFileSync(badJson, "{not-json");
      assert.ok(Array.isArray(loadSafetyConfig(badJson).blockedApps));

      const wrongTypes = path.join(tmpDir, "wrong.json");
      fs.writeFileSync(wrongTypes, JSON.stringify({ blockedApps: "nope", allowedApps: [123, "Notes"] }));
      const loaded = loadSafetyConfig(wrongTypes);
      assert.ok(loaded.blockedApps.includes("1Password"));
      assert.deepEqual(loaded.allowedApps, ["Notes"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
