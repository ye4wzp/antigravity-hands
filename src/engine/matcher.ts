import { types } from "node:util";
import type { OcrLine, Point, Rect } from "../types.js";

export interface MatchOptions {
  exclude?: string | RegExp;
  role?: string;
  maxLength?: number;
}

export interface ObserveItem {
  ref: string;
  role: string;
  label: string;
  value: string | null;
  bounds: Rect;
  center: Point;
}

const LEADING_OCR_ICON_NOISE = /^[\s/\\•·○◎口夕✎✏️+*\-—|[\]()「」【】.…]+/u;
const TRAILING_OCR_NOISE = /[.…:：,，;；\s]+$/u;

/**
 * Strips leading icon misreads (e.g. `"/ Edit"`, `"夕编辑"`, `"✎ Edit"`) and trailing
 * ellipsis/punctuation (`"上传图片.."`) common across Apple Vision, Windows.Media.Ocr,
 * and Tesseract without emptying pure-symbol labels like `"+"` or `"/"`.
 */
export function stripOcrIconNoise(text: string): string {
  const trimmed = text.trim();
  const stripped = trimmed
    .replace(LEADING_OCR_ICON_NOISE, "")
    .replace(TRAILING_OCR_NOISE, "")
    .trim();
  return stripped.length > 0 ? stripped : trimmed;
}

function isRegExpLike(val: unknown): val is RegExp {
  return val instanceof RegExp || types.isRegExp(val);
}

function toSafeRegex(re: RegExp): RegExp {
  const flags = re.flags.replace(/g/g, "");
  return new RegExp(re.source, flags);
}

function matchesExclude(text: string, exclude?: string | RegExp): boolean {
  if (!exclude) return false;
  if (typeof exclude === "string") {
    const ex = exclude.trim().toLowerCase();
    return ex.length > 0 && text.toLowerCase().includes(ex);
  }
  if (isRegExpLike(exclude)) {
    return toSafeRegex(exclude).test(text);
  }
  return false;
}

/**
 * Scores how cleanly `candidate` matches `query` (higher is better; `-1` = no match).
 * Strongly prefers exact matches and icon-prefixed short button labels (`"/ Edit"`,
 * `"夕编辑"`, `"上传图片.."`) over long description paragraphs containing the same words.
 */
export function scoreTextMatch(
  candidate: string,
  query: string | RegExp,
  opts?: MatchOptions
): number {
  const raw = candidate.trim();
  if (!raw) return -1;
  if (opts?.maxLength !== undefined && raw.length > opts.maxLength) return -1;
  if (matchesExclude(raw, opts?.exclude)) return -1;

  const cleaned = stripOcrIconNoise(raw);

  if (isRegExpLike(query)) {
    const safe = toSafeRegex(query);
    const mClean = safe.exec(cleaned);
    const mRaw = safe.exec(raw);
    const m = mClean ?? mRaw;
    if (!m) return -1;
    const matchedLen = Math.max(1, m[0].length);
    if (mClean && matchedLen === cleaned.length) {
      const noisePenalty = Math.min(200, Math.max(0, raw.length - cleaned.length) * 10);
      return 3000 - noisePenalty;
    }
    const ratio = matchedLen / Math.max(1, raw.length);
    const extraPenalty = Math.min(450, Math.max(0, raw.length - matchedLen) * 5);
    return 2000 + Math.round(ratio * 600) - extraPenalty;
  }

  const needle = query.trim().toLowerCase();
  if (!needle) return -1;
  const rawLow = raw.toLowerCase();
  const cleanLow = cleaned.toLowerCase();

  if (rawLow === needle) {
    return 4000;
  }
  if (cleanLow === needle) {
    const noisePenalty = Math.min(200, Math.max(0, rawLow.length - needle.length) * 10);
    return 3000 - noisePenalty;
  }

  const idx = rawLow.indexOf(needle);
  const cleanIdx = cleanLow.indexOf(needle);
  if (idx < 0 && cleanIdx < 0) return -1;

  const ratio = needle.length / Math.max(1, rawLow.length);
  const extraPenalty = Math.min(450, Math.max(0, rawLow.length - needle.length) * 5);
  let boundaryBonus = 0;
  if (idx >= 0) {
    const before = idx === 0 ? " " : rawLow[idx - 1] ?? " ";
    const after =
      idx + needle.length >= rawLow.length ? " " : rawLow[idx + needle.length] ?? " ";
    const isAsciiWord = /^[a-z0-9]/.test(needle);
    if (!isAsciiWord || (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after))) {
      boundaryBonus = 120;
    }
  }
  return 2000 + Math.round(ratio * 600) + boundaryBonus - extraPenalty;
}

/**
 * Selects the highest-scoring OCR line across all OS OCR engines (macOS Vision,
 * Windows.Media.Ocr, Linux Tesseract).
 */
export function pickBestOcrLine(
  lines: OcrLine[],
  query: string | RegExp,
  opts?: MatchOptions
): OcrLine | null {
  let best: OcrLine | null = null;
  let bestScore = -1;

  for (const line of lines) {
    const base = scoreTextMatch(line.text, query, opts);
    if (base < 0) continue;
    const confBonus = Math.round((line.confidence ?? 0.5) * 20);
    const total = base + confBonus;
    if (total > bestScore) {
      bestScore = total;
      best = line;
    }
  }
  return best;
}

function itemMatchesRole(item: ObserveItem, role?: string): boolean {
  if (!role) return true;
  return item.role.toLowerCase().includes(role.trim().toLowerCase());
}

function scoreItem(item: ObserveItem, query: string | RegExp, opts?: MatchOptions): number {
  if (!itemMatchesRole(item, opts?.role)) return -1;
  const labelScore = scoreTextMatch(item.label, query, opts);
  const valueScore = item.value ? scoreTextMatch(item.value, query, opts) - 50 : -1;
  return Math.max(labelScore, valueScore);
}

export function findBestItem(
  items: ObserveItem[],
  query: string | RegExp,
  opts?: MatchOptions
): ObserveItem | null {
  let best: ObserveItem | null = null;
  let bestScore = -1;
  for (const item of items) {
    const s = scoreItem(item, query, opts);
    if (s > bestScore) {
      bestScore = s;
      best = item;
    }
  }
  return best;
}

function resolveAnchor(
  items: ObserveItem[],
  anchor: string | RegExp | ObserveItem
): ObserveItem | null {
  if (typeof anchor === "object" && anchor !== null && !isRegExpLike(anchor)) {
    return anchor;
  }
  if (typeof anchor === "string" && anchor.startsWith("@")) {
    return items.find((i) => i.ref === anchor) ?? null;
  }
  return findBestItem(items, anchor);
}

export function findItemBelow(
  items: ObserveItem[],
  anchor: string | RegExp | ObserveItem,
  query: string | RegExp,
  opts?: MatchOptions & { maxDy?: number; maxDx?: number }
): ObserveItem | null {
  const anchorItem = resolveAnchor(items, anchor);
  if (!anchorItem) return null;
  const maxDy = opts?.maxDy ?? 260;
  const maxDx = opts?.maxDx;

  let best: ObserveItem | null = null;
  let bestScore = -1;

  for (const item of items) {
    if (item.ref === anchorItem.ref) continue;
    const dy = item.center.y - anchorItem.center.y;
    if (dy <= 0 || dy > maxDy) continue;
    const dx = Math.abs(item.center.x - anchorItem.center.x);
    if (maxDx !== undefined && dx > maxDx) continue;

    const textScore = scoreItem(item, query, opts);
    if (textScore < 0) continue;

    // Gentle proximity tie-breaker so the button closest below the anchor wins
    const proximityBonus = Math.round(((maxDy - dy) / Math.max(1, maxDy)) * 220);
    const total = textScore + proximityBonus;
    if (total > bestScore) {
      bestScore = total;
      best = item;
    }
  }
  return best;
}

export function findItemNear(
  items: ObserveItem[],
  anchor: string | RegExp | ObserveItem,
  query: string | RegExp,
  opts?: MatchOptions & { maxDist?: number }
): ObserveItem | null {
  const anchorItem = resolveAnchor(items, anchor);
  if (!anchorItem) return null;
  const maxDist = opts?.maxDist ?? 280;

  let best: ObserveItem | null = null;
  let bestScore = -1;

  for (const item of items) {
    if (item.ref === anchorItem.ref) continue;
    const dist = Math.hypot(
      item.center.x - anchorItem.center.x,
      item.center.y - anchorItem.center.y
    );
    if (dist > maxDist) continue;

    const textScore = scoreItem(item, query, opts);
    if (textScore < 0) continue;

    const proximityBonus = Math.round(((maxDist - dist) / Math.max(1, maxDist)) * 240);
    const total = textScore + proximityBonus;
    if (total > bestScore) {
      bestScore = total;
      best = item;
    }
  }
  return best;
}

export function isItemNearBottom(
  items: ObserveItem[],
  refOrItem: string | ObserveItem,
  windowBounds: Rect | undefined,
  marginRatio = 0.16
): boolean {
  if (!windowBounds || windowBounds.height <= 0) return false;
  const item =
    typeof refOrItem === "string"
      ? items.find((i) => i.ref === refOrItem) ?? null
      : refOrItem;
  if (!item) return false;
  const bottomEdge = windowBounds.y + windowBounds.height;
  const itemBottom = item.bounds.y + item.bounds.height;
  return itemBottom >= bottomEdge - windowBounds.height * marginRatio;
}
