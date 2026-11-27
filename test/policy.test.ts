import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SafetyPolicyEngine } from "../src/safety/policy.js";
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
});
