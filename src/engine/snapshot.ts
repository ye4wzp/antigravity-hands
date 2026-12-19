import crypto from "node:crypto";
import {
  HandsError,
  type AnnotatedMark,
  type AxNode,
  type AxSnapshotResult,
  type OcrLine,
  type Rect,
  type SemanticSelector,
  type SnapshotModality,
  type StoredSnapshot,
} from "../types.js";

const MAX_STORED_SNAPSHOTS = 24;
const DEFAULT_STALE_MS = 120_000;

export class SnapshotStore {
  private snapshots = new Map<string, StoredSnapshot>();
  private order: string[] = [];
  private counter = 0;

  public save(raw: AxSnapshotResult, modality?: SnapshotModality): StoredSnapshot {
    const suffix = crypto.randomBytes(2).toString("hex");
    const snapshot_id = `s_${++this.counter}_${suffix}`;
    const stored: StoredSnapshot = {
      ...raw,
      snapshot_id,
      captured_at: Date.now(),
      ...(modality ? { modality } : {}),
    };

    this.snapshots.set(snapshot_id, stored);
    this.order.push(snapshot_id);
    while (this.order.length > MAX_STORED_SNAPSHOTS) {
      const oldest = this.order.shift();
      if (oldest) this.snapshots.delete(oldest);
    }

    return stored;
  }

  public saveMarks(params: {
    app: string;
    pid?: number;
    window_id?: number;
    window_title?: string;
    window_bounds?: Rect;
    marks: AnnotatedMark[];
  }): StoredSnapshot {
    const nodes: AxNode[] = params.marks.map((m) => ({
      ref: m.ref,
      role: m.role,
      label: m.label,
      value: null,
      enabled: true,
      focused: false,
      is_secure: false,
      bounds: m.bounds,
      actions: [],
      path: [],
    }));
    return this.save(
      {
        app: params.app,
        pid: params.pid ?? 0,
        window_id: params.window_id,
        window_title: params.window_title ?? params.app,
        window_bounds: params.window_bounds,
        nodes,
        truncated: false,
      },
      "marks"
    );
  }

  public mergeOcrLines(
    base: AxSnapshotResult,
    lines: OcrLine[],
    modality: SnapshotModality = base.nodes.length > 0 ? "both" : "ocr"
  ): StoredSnapshot {
    const existingCenters = base.nodes.map((n) => ({
      x: n.bounds.x + n.bounds.width / 2,
      y: n.bounds.y + n.bounds.height / 2,
    }));

    const mergedNodes: AxNode[] = [...base.nodes];
    let markIdx = 0;

    for (const line of lines) {
      const overlaps = existingCenters.some(
        (c) => Math.hypot(c.x - line.center.x, c.y - line.center.y) < 18
      );
      if (overlaps) continue;
      markIdx += 1;
      existingCenters.push(line.center);
      mergedNodes.push({
        ref: `@m${markIdx}`,
        role: "OCRText",
        label: line.text.slice(0, 140),
        value: null,
        enabled: true,
        focused: false,
        is_secure: false,
        bounds: line.bounds,
        actions: [],
        path: [],
      });
    }

    return this.save(
      {
        ...base,
        nodes: mergedNodes,
      },
      modality
    );
  }

  public get(snapshotId?: string): StoredSnapshot | null {
    if (snapshotId) {
      return this.snapshots.get(snapshotId) ?? null;
    }
    const latestId = this.order[this.order.length - 1];
    return latestId ? (this.snapshots.get(latestId) ?? null) : null;
  }

  public resolveRef(
    rawRef: string,
    snapshotId?: string,
    maxAgeMs = DEFAULT_STALE_MS
  ): { snapshot: StoredSnapshot; node: AxNode } {
    const snapshot = this.get(snapshotId);
    if (!snapshot) {
      throw new HandsError({
        code: "stale_snapshot",
        message: snapshotId
          ? `Snapshot "${snapshotId}" not found or expired. Take a fresh hands_observe or hands_ax_snapshot first.`
          : "No snapshot available. Take a fresh hands_observe or hands_ax_snapshot first.",
        retryable: true,
      });
    }

    const now = Date.now();
    if (now - snapshot.captured_at > maxAgeMs) {
      throw new HandsError({
        code: "stale_snapshot",
        message: `Snapshot "${snapshot.snapshot_id}" is older than ${Math.round(maxAgeMs / 1000)}s. Refresh with hands_observe.`,
        retryable: true,
      });
    }

    const normalizedRef = rawRef.startsWith("@") ? rawRef : `@${rawRef}`;
    const node = snapshot.nodes.find((n) => n.ref === normalizedRef);
    if (node) {
      return { snapshot, node };
    }

    // When no explicit snapshot_id was pinned, scripts frequently pair `observe({ mode: "ax" })`
    // and `observe({ mode: "ocr" })` (or `screenshot({ annotate: true })`) on the same window.
    // If the latest snapshot contains no nodes in the requested ref namespace (`@e` vs `@m`),
    // fall back to the newest unexpired snapshot of the same window (or app) that carries that
    // modality — without resurrecting refs from superseded snapshots of the same modality.
    if (!snapshotId) {
      const refPrefix = normalizedRef.startsWith("@m")
        ? "@m"
        : normalizedRef.startsWith("@e")
          ? "@e"
          : null;
      const coversPrefix = (snap: StoredSnapshot, prefix: "@e" | "@m"): boolean => {
        if (snap.modality) {
          if (prefix === "@e") return snap.modality === "ax" || snap.modality === "both";
          return snap.modality === "ocr" || snap.modality === "marks" || snap.modality === "both";
        }
        return snap.nodes.some((n) => n.ref.startsWith(prefix));
      };
      const isSameWindow = (a: StoredSnapshot, b: StoredSnapshot): boolean => {
        if (a.window_id !== undefined || b.window_id !== undefined) {
          return a.window_id !== undefined && b.window_id !== undefined && a.window_id === b.window_id;
        }
        const appA = a.app.trim().toLowerCase();
        const appB = b.app.trim().toLowerCase();
        if (!appA || appA === "desktop" || appA !== appB) return false;
        if (a.pid > 0 && b.pid > 0 && a.pid !== b.pid) return false;
        return true;
      };
      const latestHasSameNamespace = refPrefix !== null && coversPrefix(snapshot, refPrefix);

      if (refPrefix && !latestHasSameNamespace) {
        for (let i = this.order.length - 2; i >= 0; i -= 1) {
          const candId = this.order[i];
          if (!candId) continue;
          const cand = this.snapshots.get(candId);
          if (!cand) continue;
          if (now - cand.captured_at > maxAgeMs) continue;
          if (!isSameWindow(snapshot, cand)) continue;
          if (!coversPrefix(cand, refPrefix)) continue;

          const hit = cand.nodes.find((n) => n.ref === normalizedRef);
          if (hit) {
            return { snapshot: cand, node: hit };
          }
          // Stop at the newest snapshot of this modality so older superseded snapshots
          // from previous page states are never resurrected.
          break;
        }
      }
    }

    throw new HandsError({
      code: "element_not_found",
      message: `Element ref "${normalizedRef}" not found in snapshot "${snapshot.snapshot_id}" (${snapshot.nodes.length} nodes).`,
      retryable: true,
    });
  }

  public findSemantic(
    snapshot: StoredSnapshot,
    selector: SemanticSelector
  ): AxNode | null {
    const wantLabel = selector.label?.trim().toLowerCase();
    const wantRole = selector.role?.trim().toLowerCase();
    const wantValue = selector.value?.trim().toLowerCase();
    if (!wantLabel && !wantRole && !wantValue) {
      return null;
    }

    const matches = (node: AxNode, exactLabel: boolean): boolean => {
      if (wantRole && !node.role.toLowerCase().includes(wantRole)) return false;
      if (wantLabel) {
        const lbl = node.label.trim().toLowerCase();
        if (exactLabel ? lbl !== wantLabel : !lbl.includes(wantLabel)) {
          return false;
        }
      }
      if (wantValue) {
        const val = (node.value ?? "").trim().toLowerCase();
        if (!val.includes(wantValue)) return false;
      }
      return true;
    };

    const exactHit = snapshot.nodes.find((n) => matches(n, true));
    if (exactHit) return exactHit;

    const partialHits = snapshot.nodes.filter((n) => matches(n, false));
    if (partialHits.length === 0) return null;
    if (wantLabel && partialHits.length > 1) {
      partialHits.sort((a, b) => a.label.trim().length - b.label.trim().length);
    }
    return partialHits[0] ?? null;
  }

  public static formatCompact(snapshot: StoredSnapshot): string {
    const header = [
      `snapshot_id: ${snapshot.snapshot_id}`,
      `app: ${snapshot.app}${snapshot.pid ? ` (pid ${snapshot.pid})` : ""}`,
      snapshot.window_id !== undefined ? `window_id: ${snapshot.window_id}` : null,
      `title: "${snapshot.window_title}"`,
      snapshot.window_bounds
        ? `bounds: [${Math.round(snapshot.window_bounds.x)},${Math.round(snapshot.window_bounds.y)},${Math.round(snapshot.window_bounds.width)}x${Math.round(snapshot.window_bounds.height)}]`
        : null,
      `nodes: ${snapshot.nodes.length}${snapshot.truncated ? " (truncated)" : ""}`,
    ]
      .filter(Boolean)
      .join(" | ");

    const lines = [header];
    for (const n of snapshot.nodes) {
      const b = n.bounds;
      const cx = Math.round(b.x + b.width / 2);
      const cy = Math.round(b.y + b.height / 2);
      const valPart = n.is_secure
        ? " [SECURE]"
        : n.value && n.value.length > 0
          ? ` val=${JSON.stringify(n.value.slice(0, 80))}`
          : "";
      const stateFlags = [
        !n.enabled ? "disabled" : null,
        n.focused ? "focused" : null,
      ]
        .filter(Boolean)
        .join(",");
      const acts = n.actions.length > 0 ? ` [${n.actions.join(",")}]` : "";
      lines.push(
        `${n.ref} (${n.role}) ${JSON.stringify(n.label)}${valPart}${stateFlags ? ` {${stateFlags}}` : ""} @(${cx},${cy} ${Math.round(b.width)}x${Math.round(b.height)})${acts}`
      );
    }

    return lines.join("\n");
  }
}
