import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type AuditSource = "mcp" | "script" | "batch" | "sidecar" | "driver";
export type AuditSeverity = "info" | "warn" | "error";

export type AnomalyCode =
  | "hard_error"
  | "capture_degraded"
  | "ax_fallback_ocr"
  | "script_arg_coerced"
  | "driver_resource_warn"
  | "driver_exit"
  | "focus_mismatch"
  | "emergency_stop";

export interface AuditRecord {
  ts: string;
  source: AuditSource;
  tool: string;
  mode?: string;
  app?: string | null;
  window_id?: number | null;
  duration_ms?: number;
  ok: boolean;
  severity: AuditSeverity;
  error_code?: string;
  anomalies?: AnomalyCode[];
  summary: string;
  meta?: Record<string, string | number | boolean>;
}

export interface AuditInput {
  ts?: string;
  source: AuditSource;
  tool: string;
  mode?: string;
  app?: string | null;
  window_id?: number | null;
  duration_ms?: number;
  ok: boolean;
  severity?: AuditSeverity;
  error_code?: string;
  anomalies?: AnomalyCode[];
  summary: string;
  meta?: Record<string, string | number | boolean>;
}

export interface AuditSummary {
  window_hours: number;
  generated_at: string;
  log_dir: string;
  total_ops: number;
  ok_ops: number;
  error_ops: number;
  warn_ops: number;
  success_rate: number;
  latency_ms: {
    samples: number;
    p50: number;
    p95: number;
    max: number;
  };
  error_counts: Record<string, number>;
  anomaly_counts: Record<string, number>;
  by_tool: Array<{ tool: string; count: number; errors: number; warns: number; avg_ms: number }>;
  by_app: Array<{ app: string; count: number; errors: number; warns: number }>;
  recent_issues: AuditRecord[];
  corrupt_lines: number;
  read_errors: string[];
}

export interface PruneResult {
  pruned: number;
  kept: number;
  aborted: boolean;
  error?: string;
}

const AUDIT_FILE_RE = /^audit-(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
const DEFAULT_RETENTION_DAYS = 7;
const SOFT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const HARD_MAX_FILE_BYTES = 12 * 1024 * 1024;

export function getDefaultAuditDir(): string {
  const override = process.env.ANTIGRAVITY_HANDS_AUDIT_DIR?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".gemini", "antigravity-hands", "logs");
}

function formatLocalDay(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseStrictAuditDay(fileName: string): Date | null {
  const m = AUDIT_FILE_RE.exec(fileName);
  if (!m) return null;
  const y = Number.parseInt(m[1]!, 10);
  const mo = Number.parseInt(m[2]!, 10);
  const da = Number.parseInt(m[3]!, 10);
  if (mo < 1 || mo > 12 || da < 1 || da > 31) return null;
  const dt = new Date(y, mo - 1, da, 0, 0, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== da) {
    return null;
  }
  return dt;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

export function classifyAuditRecord(input: AuditInput): AuditRecord {
  const anomalies = new Set<AnomalyCode>(input.anomalies ?? []);

  if (!input.ok) {
    if (input.error_code === "emergency_stop") {
      anomalies.add("emergency_stop");
    } else if (input.error_code === "focus_mismatch") {
      anomalies.add("focus_mismatch");
    } else {
      anomalies.add("hard_error");
    }
  }

  let severity: AuditSeverity = input.severity ?? "info";
  if (!input.ok) {
    severity = "error";
  } else if (anomalies.size > 0 && severity === "info") {
    severity = "warn";
  }

  const record: AuditRecord = {
    ts: input.ts ?? new Date().toISOString(),
    source: input.source,
    tool: input.tool,
    ok: input.ok,
    severity,
    summary: String(input.summary ?? "").slice(0, 220),
  };

  if (input.mode) record.mode = input.mode;
  if (input.app !== undefined && input.app !== null) record.app = input.app;
  if (typeof input.window_id === "number") record.window_id = input.window_id;
  if (typeof input.duration_ms === "number" && Number.isFinite(input.duration_ms)) {
    record.duration_ms = Math.max(0, Math.round(input.duration_ms));
  }
  if (input.error_code) record.error_code = input.error_code;
  if (anomalies.size > 0) record.anomalies = [...anomalies];
  if (input.meta && Object.keys(input.meta).length > 0) record.meta = input.meta;

  return record;
}

export class AuditLogger {
  public readonly dir: string;
  public readonly enabled: boolean;
  public readonly retentionDays: number;
  private lastPruneDay = "";
  private readonly throttleMap = new Map<string, number>();
  private readonly summaryCache = new Map<string, { fingerprint: string; at: number; summary: AuditSummary }>();

  constructor(options?: { dir?: string; enabled?: boolean; retentionDays?: number }) {
    const runningUnderNodeTest = Boolean(process.env.NODE_TEST_CONTEXT);
    const hasExplicitDir = Boolean(options?.dir || process.env.ANTIGRAVITY_HANDS_AUDIT_DIR);
    this.enabled = options?.enabled ?? (!runningUnderNodeTest || hasExplicitDir);
    this.dir = options?.dir ?? getDefaultAuditDir();
    const rawRet = options?.retentionDays;
    this.retentionDays =
      typeof rawRet === "number" && Number.isFinite(rawRet)
        ? Math.max(1, Math.floor(rawRet))
        : DEFAULT_RETENTION_DAYS;
  }

  public filePathForDate(date = new Date()): string {
    return path.join(this.dir, `audit-${formatLocalDay(date)}.jsonl`);
  }

  public record(input: AuditInput, options?: { throttleKey?: string; throttleMs?: number }): AuditRecord | null {
    const entry = classifyAuditRecord(input);
    if (!this.enabled) return entry;

    if (options?.throttleKey && options.throttleMs && options.throttleMs > 0) {
      const now = Date.now();
      const prev = this.throttleMap.get(options.throttleKey) ?? 0;
      if (now - prev < options.throttleMs) {
        return null;
      }
      this.throttleMap.set(options.throttleKey, now);
      if (this.throttleMap.size > 200) {
        const oldestKey = this.throttleMap.keys().next().value;
        if (oldestKey) this.throttleMap.delete(oldestKey);
      }
    }

    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const nowDate = new Date(entry.ts);
      const wallNow = new Date();
      const validDate = Number.isFinite(nowDate.getTime()) ? nowDate : wallNow;
      const dayKey = formatLocalDay(validDate);
      const filePath = path.join(this.dir, `audit-${dayKey}.jsonl`);

      // Bound daily file growth without losing high-priority warnings/errors early
      let currentBytes = 0;
      try {
        currentBytes = fs.statSync(filePath).size;
      } catch {
        currentBytes = 0;
      }
      if (entry.severity === "info" && currentBytes >= SOFT_MAX_FILE_BYTES) {
        return entry;
      }
      if (currentBytes >= HARD_MAX_FILE_BYTES) {
        return entry;
      }

      fs.appendFileSync(filePath, JSON.stringify(entry) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      this.summaryCache.clear();

      // Always prune relative to real wall-clock time (never caller-supplied `input.ts`)
      // so a future-dated record cannot wipe valid audit logs; only latch `lastPruneDay` on success.
      const todayKey = formatLocalDay(wallNow);
      if (this.lastPruneDay !== todayKey) {
        const pruneRes = this.pruneOldFiles(wallNow);
        if (!pruneRes.aborted) {
          this.lastPruneDay = todayKey;
        }
      }
    } catch {
      // Audit logging must never disrupt or crash desktop automation
    }

    return entry;
  }

  /**
   * Fail-closed retention cleanup:
   * - Only removes files strictly matching `audit-YYYY-MM-DD.jsonl` older than `retentionDays`.
   * - Aborts immediately without deleting anything if directory inspection fails.
   * - Never touches non-matching files or files within the retention window.
   */
  public pruneOldFiles(now = new Date()): PruneResult {
    if (!this.enabled) {
      return { pruned: 0, kept: 0, aborted: false };
    }
    let names: string[];
    try {
      if (!fs.existsSync(this.dir)) {
        return { pruned: 0, kept: 0, aborted: false };
      }
      names = fs.readdirSync(this.dir);
    } catch (err) {
      return {
        pruned: 0,
        kept: 0,
        aborted: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // Use calendar-day arithmetic so 23h/25h DST transitions never prune a day early.
    const cutoffDate = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - (this.retentionDays - 1),
      0,
      0,
      0,
      0
    );
    const cutoffMs = cutoffDate.getTime();

    let pruned = 0;
    let kept = 0;
    for (const name of names) {
      const fileDate = parseStrictAuditDay(name);
      if (!fileDate) {
        // Non-audit file — leave untouched
        continue;
      }
      if (fileDate.getTime() < cutoffMs) {
        const targetPath = path.join(this.dir, name);
        try {
          const st = fs.lstatSync(targetPath);
          if (!st.isFile()) {
            // Skip unexpected directories/symlinks instead of aborting mid-loop with EISDIR
            continue;
          }
          fs.rmSync(targetPath, { force: true });
          pruned += 1;
        } catch (err) {
          return {
            pruned,
            kept,
            aborted: true,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      } else {
        kept += 1;
      }
    }

    return { pruned, kept, aborted: false };
  }

  public summarize(options?: {
    hours?: number;
    maxRecentIssues?: number;
    now?: Date;
  }): AuditSummary {
    const rawHours = options?.hours;
    const windowHours =
      typeof rawHours === "number" && Number.isFinite(rawHours)
        ? Math.max(1, Math.min(24 * 30, rawHours))
        : 24;
    const rawMax = options?.maxRecentIssues;
    const maxRecentIssues =
      typeof rawMax === "number" && Number.isFinite(rawMax)
        ? Math.max(1, Math.min(100, Math.floor(rawMax)))
        : 15;
    const now = options?.now ?? new Date();
    const nowMs = now.getTime();
    const cutoffMs = nowMs - windowHours * 60 * 60 * 1000;

    const empty: AuditSummary = {
      window_hours: windowHours,
      generated_at: now.toISOString(),
      log_dir: this.dir,
      total_ops: 0,
      ok_ops: 0,
      error_ops: 0,
      warn_ops: 0,
      success_rate: 100,
      latency_ms: { samples: 0, p50: 0, p95: 0, max: 0 },
      error_counts: {},
      anomaly_counts: {},
      by_tool: [],
      by_app: [],
      recent_issues: [],
      corrupt_lines: 0,
      read_errors: [],
    };

    if (!this.enabled) return empty;
    if (!fs.existsSync(this.dir)) return empty;

    let names: string[];
    try {
      names = fs.readdirSync(this.dir).sort();
    } catch (err) {
      empty.read_errors.push(
        `readdir(${this.dir}): ${err instanceof Error ? err.message : String(err)}`
      );
      return empty;
    }

    const cutoffDayStart = new Date(cutoffMs);
    cutoffDayStart.setHours(0, 0, 0, 0);
    // Include one extra day buffer for timezone edge cases
    const fileCutoffMs = cutoffDayStart.getTime() - 24 * 60 * 60 * 1000;

    const cacheKey = !options?.now ? `${windowHours}:${maxRecentIssues}` : null;
    let fingerprint = "";
    const candidateFiles: Array<{ name: string; fullPath: string }> = [];
    for (const name of names) {
      const fileDate = parseStrictAuditDay(name);
      if (!fileDate) continue;
      if (fileDate.getTime() < fileCutoffMs) continue;
      const fullPath = path.join(this.dir, name);
      candidateFiles.push({ name, fullPath });
      if (cacheKey) {
        try {
          const st = fs.statSync(fullPath);
          fingerprint += `${name}:${st.size}:${Math.trunc(st.mtimeMs)};`;
        } catch {
          fingerprint += `${name}:err;`;
        }
      }
    }
    if (cacheKey) {
      const cached = this.summaryCache.get(cacheKey);
      if (cached && cached.fingerprint === fingerprint && nowMs - cached.at < 30_000) {
        return cached.summary;
      }
    }

    const durations: number[] = [];
    const errorCountsMap = new Map<string, number>();
    const anomalyCountsMap = new Map<string, number>();
    const toolMap = new Map<string, { count: number; errors: number; warns: number; durSum: number; durN: number }>();
    const appMap = new Map<string, { count: number; errors: number; warns: number }>();
    const issues: AuditRecord[] = [];

    for (const { name, fullPath } of candidateFiles) {
      let raw: string;
      try {
        raw = fs.readFileSync(fullPath, "utf8");
      } catch (err) {
        empty.read_errors.push(
          `read(${name}): ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }

      for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          empty.corrupt_lines += 1;
          continue;
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          empty.corrupt_lines += 1;
          continue;
        }
        const rec = parsed as AuditRecord;
        if (typeof rec.ts !== "string") {
          empty.corrupt_lines += 1;
          continue;
        }
        const tsMs = Date.parse(rec.ts);
        if (!Number.isFinite(tsMs) || tsMs < cutoffMs || tsMs > nowMs + 60_000) {
          continue;
        }

        empty.total_ops += 1;
        if (rec.ok) {
          empty.ok_ops += 1;
        } else {
          empty.error_ops += 1;
        }
        if (rec.severity === "warn") {
          empty.warn_ops += 1;
        }

        if (typeof rec.duration_ms === "number" && Number.isFinite(rec.duration_ms)) {
          durations.push(rec.duration_ms);
        }

        if (typeof rec.error_code === "string" && rec.error_code) {
          errorCountsMap.set(rec.error_code, (errorCountsMap.get(rec.error_code) ?? 0) + 1);
        }
        if (Array.isArray(rec.anomalies)) {
          for (const a of rec.anomalies) {
            if (typeof a === "string" && a) {
              anomalyCountsMap.set(a, (anomalyCountsMap.get(a) ?? 0) + 1);
            }
          }
        }

        const tKey = typeof rec.tool === "string" && rec.tool ? rec.tool : "unknown";
        const tStat = toolMap.get(tKey) ?? { count: 0, errors: 0, warns: 0, durSum: 0, durN: 0 };
        tStat.count += 1;
        if (!rec.ok) tStat.errors += 1;
        if (rec.severity === "warn") tStat.warns += 1;
        if (typeof rec.duration_ms === "number" && Number.isFinite(rec.duration_ms)) {
          tStat.durSum += rec.duration_ms;
          tStat.durN += 1;
        }
        toolMap.set(tKey, tStat);

        if (typeof rec.app === "string" && rec.app) {
          const aStat = appMap.get(rec.app) ?? { count: 0, errors: 0, warns: 0 };
          aStat.count += 1;
          if (!rec.ok) aStat.errors += 1;
          if (rec.severity === "warn") aStat.warns += 1;
          appMap.set(rec.app, aStat);
        }

        if (rec.severity !== "info") {
          issues.push(rec);
          if (issues.length > maxRecentIssues * 4) {
            issues.splice(0, issues.length - maxRecentIssues);
          }
        }
      }
    }

    durations.sort((a, b) => a - b);
    empty.success_rate =
      empty.total_ops > 0
        ? Math.round((empty.ok_ops / empty.total_ops) * 1000) / 10
        : 100;
    empty.latency_ms = {
      samples: durations.length,
      p50: percentile(durations, 50),
      p95: percentile(durations, 95),
      max: durations.length > 0 ? Math.round(durations[durations.length - 1]!) : 0,
    };
    const errorCounts: Record<string, number> = {};
    for (const [k, v] of errorCountsMap) {
      Object.defineProperty(errorCounts, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    const anomalyCounts: Record<string, number> = {};
    for (const [k, v] of anomalyCountsMap) {
      Object.defineProperty(anomalyCounts, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    empty.error_counts = errorCounts;
    empty.anomaly_counts = anomalyCounts;
    empty.by_tool = [...toolMap.entries()]
      .map(([tool, s]) => ({
        tool,
        count: s.count,
        errors: s.errors,
        warns: s.warns,
        avg_ms: s.durN > 0 ? Math.round(s.durSum / s.durN) : 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 12);
    empty.by_app = [...appMap.entries()]
      .map(([app, s]) => ({
        app,
        count: s.count,
        errors: s.errors,
        warns: s.warns,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);
    empty.recent_issues = issues.slice(-maxRecentIssues).reverse();

    if (cacheKey) {
      if (this.summaryCache.size > 8) {
        const first = this.summaryCache.keys().next().value;
        if (first) this.summaryCache.delete(first);
      }
      this.summaryCache.set(cacheKey, { fingerprint, at: nowMs, summary: empty });
    }

    return empty;
  }
}

export function formatAuditOneLiner(summary: AuditSummary): string {
  const label = summary.window_hours === 24 ? "recent_24h" : `recent_${summary.window_hours}h`;
  if (summary.total_ops === 0 && summary.read_errors.length === 0) {
    return `${label}: 0 ops recorded (0 errors, 0 warnings)`;
  }

  const topAnomalies = Object.entries(summary.anomaly_counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, v]) => `${k}(${v})`)
    .join(", ");

  const parts = [
    `${label}: ${summary.total_ops} ops (${summary.success_rate}% ok)`,
    `errors=${summary.error_ops} warnings=${summary.warn_ops}`,
  ];
  if (summary.latency_ms.samples > 0) {
    parts.push(`p50=${summary.latency_ms.p50}ms p95=${summary.latency_ms.p95}ms`);
  }
  if (topAnomalies) {
    parts.push(`anomalies=[${topAnomalies}]`);
  }
  if (summary.read_errors.length > 0) {
    parts.push(`read_errors=${summary.read_errors.length}`);
  }
  return parts.join(" | ");
}

export function formatAuditReport(summary: AuditSummary): string {
  const lines: string[] = [
    `Antigravity Hands — Runtime Diagnostics Report (last ${summary.window_hours}h)`,
    `Log directory: ${summary.log_dir}`,
    "",
    `Total ops:    ${summary.total_ops} (ok=${summary.ok_ops}, errors=${summary.error_ops}, warnings=${summary.warn_ops}, success=${summary.success_rate}%)`,
    `Latency:      p50=${summary.latency_ms.p50}ms · p95=${summary.latency_ms.p95}ms · max=${summary.latency_ms.max}ms (${summary.latency_ms.samples} samples)`,
  ];

  const anomalyEntries = Object.entries(summary.anomaly_counts).sort((a, b) => b[1] - a[1]);
  if (anomalyEntries.length > 0) {
    lines.push(
      `Anomalies:    ${anomalyEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`
    );
  } else {
    lines.push("Anomalies:    none");
  }

  const errorEntries = Object.entries(summary.error_counts).sort((a, b) => b[1] - a[1]);
  if (errorEntries.length > 0) {
    lines.push(
      `Error codes:  ${errorEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`
    );
  }

  if (summary.by_tool.length > 0) {
    lines.push("", "By tool:");
    for (const t of summary.by_tool.slice(0, 8)) {
      lines.push(
        `  - ${t.tool.padEnd(20)} count=${String(t.count).padEnd(5)} err=${String(t.errors).padEnd(4)} warn=${String(t.warns).padEnd(4)} avg=${t.avg_ms}ms`
      );
    }
  }

  if (summary.by_app.length > 0) {
    lines.push("", "By app:");
    for (const a of summary.by_app.slice(0, 6)) {
      lines.push(
        `  - ${a.app.padEnd(20)} count=${String(a.count).padEnd(5)} err=${String(a.errors).padEnd(4)} warn=${a.warns}`
      );
    }
  }

  if (summary.recent_issues.length > 0) {
    lines.push("", `Recent issues (latest ${summary.recent_issues.length}):`);
    for (const ev of summary.recent_issues) {
      const tags = [
        ev.severity.toUpperCase(),
        ...(ev.anomalies ?? []),
        ev.error_code ? `code=${ev.error_code}` : null,
      ]
        .filter(Boolean)
        .join(",");
      const appPart = ev.app ? ` [${ev.app}]` : "";
      const durPart = typeof ev.duration_ms === "number" ? ` (${ev.duration_ms}ms)` : "";
      lines.push(`  ${ev.ts} [${tags}] ${ev.tool}${appPart}${durPart}: ${ev.summary}`);
    }
  } else {
    lines.push("", "Recent issues: none — all monitored runs healthy.");
  }

  if (summary.corrupt_lines > 0 || summary.read_errors.length > 0) {
    lines.push(
      "",
      `Log integrity: corrupt_lines=${summary.corrupt_lines}, read_errors=${summary.read_errors.length}`
    );
    for (const e of summary.read_errors) {
      lines.push(`  ! ${e}`);
    }
  }

  return lines.join("\n");
}
