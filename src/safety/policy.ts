import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HandsError,
  type AxNode,
  type AxSnapshotResult,
  type SafetyConfig,
  type SafetyVerdict,
} from "../types.js";

export const DEFAULT_SAFETY_CONFIG: SafetyConfig = {
  blockedApps: [
    "1Password",
    "Keychain Access",
    "钥匙串访问",
    "Bitwarden",
    "KeePassXC",
    "Dashlane",
    "LastPass",
    "Passwords",
    "密码",
  ],
  allowedApps: [],
  destructiveKeywords: [
    "send",
    "delete",
    "empty trash",
    "erase",
    "format",
    "pay",
    "purchase",
    "checkout",
    "transfer",
    "submit order",
    "confirm payment",
    "发送",
    "删除",
    "彻底删除",
    "清空废纸篓",
    "支付",
    "付款",
    "确认支付",
    "转账",
    "注销",
    "卸载",
  ],
  blockSecureFields: true,
  allowDestructiveByDefault: false,
};

const SECURE_ROLES = new Set([
  "AXSecureTextField",
  "PasswordBox",
  "password-text",
]);

const INTERACTIVE_ACTION_ROLES = new Set([
  "AXButton",
  "AXMenuItem",
  "AXLink",
  "AXPopUpButton",
  "Button",
  "MenuItem",
  "Hyperlink",
  "push-button",
  "menu-item",
  "OCRText",
]);

const BLOCKED_BUNDLE_ID_PREFIXES = [
  "com.1password",
  "com.agilebits.onepassword",
  "com.bitwarden",
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "org.keepassxc",
  "com.dashlane",
  "com.lastpass",
];

function normalizeStringArray(val: unknown, fallback: string[]): string[] {
  if (!Array.isArray(val)) return [...fallback];
  return val.filter((item): item is string => typeof item === "string");
}

export function loadSafetyConfig(configPath?: string): SafetyConfig {
  const targetPath =
    configPath ??
    path.join(os.homedir(), ".gemini", "config", "antigravity-hands.json");

  if (!fs.existsSync(targetPath)) {
    return {
      blockedApps: [...DEFAULT_SAFETY_CONFIG.blockedApps],
      allowedApps: [...DEFAULT_SAFETY_CONFIG.allowedApps],
      destructiveKeywords: [...DEFAULT_SAFETY_CONFIG.destructiveKeywords],
      blockSecureFields: DEFAULT_SAFETY_CONFIG.blockSecureFields,
      allowDestructiveByDefault: DEFAULT_SAFETY_CONFIG.allowDestructiveByDefault,
    };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(targetPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        blockedApps: [...DEFAULT_SAFETY_CONFIG.blockedApps],
        allowedApps: [...DEFAULT_SAFETY_CONFIG.allowedApps],
        destructiveKeywords: [...DEFAULT_SAFETY_CONFIG.destructiveKeywords],
        blockSecureFields: DEFAULT_SAFETY_CONFIG.blockSecureFields,
        allowDestructiveByDefault: DEFAULT_SAFETY_CONFIG.allowDestructiveByDefault,
      };
    }
    const raw = parsed as Partial<SafetyConfig>;
    return {
      blockedApps: normalizeStringArray(raw.blockedApps, DEFAULT_SAFETY_CONFIG.blockedApps),
      allowedApps: normalizeStringArray(raw.allowedApps, DEFAULT_SAFETY_CONFIG.allowedApps),
      destructiveKeywords: normalizeStringArray(
        raw.destructiveKeywords,
        DEFAULT_SAFETY_CONFIG.destructiveKeywords
      ),
      blockSecureFields:
        typeof raw.blockSecureFields === "boolean"
          ? raw.blockSecureFields
          : DEFAULT_SAFETY_CONFIG.blockSecureFields,
      allowDestructiveByDefault:
        typeof raw.allowDestructiveByDefault === "boolean"
          ? raw.allowDestructiveByDefault
          : DEFAULT_SAFETY_CONFIG.allowDestructiveByDefault,
    };
  } catch {
    return {
      blockedApps: [...DEFAULT_SAFETY_CONFIG.blockedApps],
      allowedApps: [...DEFAULT_SAFETY_CONFIG.allowedApps],
      destructiveKeywords: [...DEFAULT_SAFETY_CONFIG.destructiveKeywords],
      blockSecureFields: DEFAULT_SAFETY_CONFIG.blockSecureFields,
      allowDestructiveByDefault: DEFAULT_SAFETY_CONFIG.allowDestructiveByDefault,
    };
  }
}

export class SafetyPolicyEngine {
  private readonly config: SafetyConfig;

  constructor(config?: Partial<SafetyConfig>) {
    this.config = {
      ...DEFAULT_SAFETY_CONFIG,
      ...config,
    };
  }

  public getConfig(): SafetyConfig {
    return {
      blockedApps: [...this.config.blockedApps],
      allowedApps: [...this.config.allowedApps],
      destructiveKeywords: [...this.config.destructiveKeywords],
      blockSecureFields: this.config.blockSecureFields,
      allowDestructiveByDefault: this.config.allowDestructiveByDefault,
    };
  }

  public checkApp(appName?: string): SafetyVerdict {
    if (!appName) return { allowed: true };
    const normalized = appName.trim().toLowerCase();
    if (!normalized) return { allowed: true };

    if (
      this.config.allowedApps.some(
        (a) => a.trim().toLowerCase() === normalized
      )
    ) {
      return { allowed: true };
    }

    const blockedMatch =
      this.config.blockedApps.find((b) => {
        const bl = b.trim().toLowerCase();
        return bl.length > 0 && (normalized === bl || normalized.startsWith(`${bl} `) || normalized.startsWith(`${bl}-`));
      }) ??
      BLOCKED_BUNDLE_ID_PREFIXES.find(
        (prefix) => normalized === prefix || normalized.startsWith(`${prefix}.`)
      );
    if (blockedMatch) {
      return {
        allowed: false,
        code: "policy_blocked",
        reason: `Application "${appName}" is protected by default safety policy (sensitive/credential app). Add it to allowedApps in ~/.gemini/config/antigravity-hands.json only if you explicitly intend to automate it.`,
      };
    }

    return { allowed: true };
  }

  public assertAppAllowed(appName?: string): void {
    const verdict = this.checkApp(appName);
    if (!verdict.allowed) {
      throw new HandsError({
        code: verdict.code ?? "policy_blocked",
        message: verdict.reason ?? `App "${appName}" is blocked by safety policy.`,
        retryable: false,
      });
    }
  }

  public checkElement(
    node: AxNode,
    options?: { allowDestructive?: boolean; isWrite?: boolean }
  ): SafetyVerdict {
    if (
      this.config.blockSecureFields &&
      (node.is_secure || SECURE_ROLES.has(node.role))
    ) {
      return {
        allowed: false,
        code: "secure_field_refused",
        reason: `Refused interaction with secure/password element ${node.ref} (${node.role}). Ask the user to enter credentials manually.`,
      };
    }

    const allowDestructive =
      options?.allowDestructive ?? this.config.allowDestructiveByDefault;

    const isPressable =
      INTERACTIVE_ACTION_ROLES.has(node.role) ||
      (Array.isArray(node.actions) &&
        node.actions.some((a) => a === "AXPress" || a === "invoke" || a === "press"));

    if (!allowDestructive && !options?.isWrite && isPressable) {
      const labelNorm = node.label.trim().toLowerCase();
      if (labelNorm) {
        const matched = this.matchDestructiveKeyword(labelNorm);
        if (matched) {
          return {
            allowed: false,
            code: "policy_blocked",
            reason: `Blocked potentially destructive action on ${node.ref} ("${node.label}", matched "${matched}"). Confirm with the user and retry with allow_destructive: true if intended.`,
          };
        }
      }
    }

    return { allowed: true };
  }

  public assertElementAllowed(
    node: AxNode,
    options?: { allowDestructive?: boolean; isWrite?: boolean }
  ): void {
    const verdict = this.checkElement(node, options);
    if (!verdict.allowed) {
      throw new HandsError({
        code: verdict.code ?? "policy_blocked",
        message: verdict.reason ?? "Action blocked by safety policy.",
        retryable: false,
      });
    }
  }

  public checkTextTarget(
    text: string,
    options?: { allowDestructive?: boolean }
  ): SafetyVerdict {
    const allowDestructive =
      options?.allowDestructive ?? this.config.allowDestructiveByDefault;
    if (allowDestructive) return { allowed: true };

    const norm = text.trim().toLowerCase();
    if (!norm) return { allowed: true };
    const matched = this.matchDestructiveKeyword(norm);
    if (matched) {
      return {
        allowed: false,
        code: "policy_blocked",
        reason: `Blocked potentially destructive OCR/visual click on "${text}" (matched "${matched}"). Confirm with the user and retry with allow_destructive: true if intended.`,
      };
    }
    return { allowed: true };
  }

  public assertTextTargetAllowed(
    text: string,
    options?: { allowDestructive?: boolean }
  ): void {
    const verdict = this.checkTextTarget(text, options);
    if (!verdict.allowed) {
      throw new HandsError({
        code: verdict.code ?? "policy_blocked",
        message: verdict.reason ?? "Action blocked by safety policy.",
        retryable: false,
      });
    }
  }

  public sanitizeSnapshot(snapshot: AxSnapshotResult): AxSnapshotResult {
    return {
      ...snapshot,
      nodes: snapshot.nodes.map((node) => {
        const isSecure = node.is_secure || SECURE_ROLES.has(node.role);
        if (!isSecure) return node;
        return {
          ...node,
          is_secure: true,
          value: null,
        };
      }),
    };
  }

  private matchDestructiveKeyword(labelLower: string): string | null {
    for (const kw of this.config.destructiveKeywords) {
      const kwLower = kw.trim().toLowerCase();
      if (!kwLower) continue;
      const isAscii = /^[a-z0-9\s]+$/.test(kwLower);
      if (isAscii) {
        const escaped = kwLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i");
        if (re.test(labelLower)) return kw;
      } else if (labelLower.includes(kwLower)) {
        return kw;
      }
    }
    return null;
  }
}
