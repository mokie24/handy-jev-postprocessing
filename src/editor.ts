/**
 * Deterministic text edits. Jev decides spans; this module applies them
 * using exact character offsets. Never generates wording.
 */
import { indexById } from "./tokenizer.js";
import type { JevDecision, WordToken } from "./types.js";

export interface Validation {
  ok: boolean;
  reason: string;
}

function getRange(
  byId: Map<string, number>,
  startId: string,
  endId: string,
): { si: number; ei: number } | null {
  const si = byId.get(startId);
  const ei = byId.get(endId);
  if (si === undefined || ei === undefined) return null;
  if (si > ei) return null;
  return { si, ei };
}

/**
 * Shared span validation. Returns ok=false with a reason for any
 * malformed / out-of-order / overlapping selection.
 */
export function validateDecision(
  tokens: WordToken[],
  d: JevDecision,
): Validation {
  const byId = indexById(tokens);
  const op = d.op.value;

  if (op === "keep") {
    return { ok: true, reason: "keep: no edit" };
  }

  const need = (id: string, name: string): Validation | null => {
    if (id === "none") return { ok: false, reason: `${name} is none` };
    if (!byId.has(id)) return { ok: false, reason: `${name} ${id} unknown` };
    return null;
  };

  if (op === "delete") {
    for (const [id, name] of [
      [d.a.value, "a"],
      [d.b.value, "b"],
    ] as const) {
      const err = need(id, name);
      if (err) return err;
    }
    const r = getRange(byId, d.a.value, d.b.value);
    if (!r) return { ok: false, reason: "delete: bad target ordering" };
    // Conservative veto (bias to keep, never reinterpret): a repetition
    // repair must leave one instance behind. If the whole target span is
    // the same word repeated (e.g. "I I"), deleting it would erase every
    // copy — that never reflects speaker intent, so preserve the original.
    // This veto can only PREVENT edits, never create or alter them.
    if (r.ei > r.si) {
      const words = tokens
        .slice(r.si, r.ei + 1)
        .map((t) => t.text.toLowerCase());
      if (words.every((w) => w === words[0])) {
        return {
          ok: false,
          reason: "delete: would erase all copies of a repeated word",
        };
      }
    }
    return { ok: true, reason: "delete ok" };
  }

  if (
    op === "paragraph" ||
    op === "line" ||
    op === "bullet"
  ) {
    for (const [id, name] of [
      [d.a.value, "a"],
      [d.b.value, "b"],
    ] as const) {
      const err = need(id, name);
      if (err) return err;
    }
    const r = getRange(byId, d.a.value, d.b.value);
    if (!r) return { ok: false, reason: `${op}: bad target ordering` };
    return { ok: true, reason: `${op} ok` };
  }

  if (op === "replace") {
    for (const [id, name] of [
      [d.a.value, "a"],
      [d.b.value, "b"],
      [d.c.value, "c"],
      [d.d.value, "d"],
      [d.e.value, "e"],
    ] as const) {
      const err = need(id, name);
      if (err) return err;
    }
    const t = getRange(byId, d.a.value, d.b.value);
    const s = getRange(byId, d.c.value, d.d.value);
    if (!t) return { ok: false, reason: "replace: bad target ordering" };
    if (!s) return { ok: false, reason: "replace: bad source ordering" };
    const ci = byId.get(d.e.value)!;
    const siS = byId.get(d.c.value)!;
    // cleanup must start at or before source start
    if (ci > siS) return { ok: false, reason: "replace: cleanup after source" };
    // source must occur after target (strictly)
    if (siS <= t.ei) {
      return { ok: false, reason: "replace: source not after target" };
    }
    // cleanup must be after target
    if (ci <= t.ei) {
      return { ok: false, reason: "replace: cleanup not after target" };
    }
    // character offsets must be monotonic (defensive; index order implies it)
    const tS = tokens[t.si].start;
    const tE = tokens[t.ei].end;
    const cS = tokens[ci].start;
    const sE = tokens[s.ei].end;
    if (!(tS <= tE && tE <= cS && cS <= sE)) {
      return { ok: false, reason: "replace: bad char ordering" };
    }
    if (sE > Number.MAX_SAFE_INTEGER) {
      return { ok: false, reason: "replace: bad offsets" };
    }
    return { ok: true, reason: "replace ok" };
  }

  return { ok: false, reason: `unknown operation ${op}` };
}

/**
 * Join three parts at the two edit seams, cleaning ONLY seam artefacts:
 * - duplicate spaces straddling a seam collapse to one (or zero before punct);
 * - whitespace immediately before punctuation at a seam is removed;
 * - a punctuation char duplicated directly by the splice (",, " or "..")
 *   drops one copy.
 * Everything else — including ellipses and unrelated punctuation elsewhere
 * in the transcript — is left untouched.
 */
export function joinAtEditBoundary(
  left: string,
  inserted: string,
  right: string,
): string {
  return joinParts([left, inserted, right]);
}

/** Join N parts left-to-right, cleaning only each pairwise seam. */
export function joinParts(parts: string[]): string {
  return parts.reduce(joinTwo).trim();
}

function joinTwo(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  let left = a;
  let right = b;
  const leftTrailing = /[ \t]$/.test(left);
  const rightLeading = /^[ \t]/.test(right);
  const rightStripped = right.replace(/^[ \t]+/, "");
  if (
    (leftTrailing || rightLeading) &&
    /^[,.;:!?]/.test(rightStripped)
  ) {
    // Whitespace immediately before punctuation at this seam: drop it.
    left = left.replace(/[ \t]+$/, "");
    right = rightStripped;
  } else if (leftTrailing && rightLeading) {
    // Duplicate spaces created by the edit: keep one.
    left = left.replace(/[ \t]+$/, " ");
    right = right.replace(/^[ \t]+/, "");
  }
  // A comma left directly before a full stop at the seam is an artefact of
  // the splice: ",." never occurs in intended text ("Book three tickets,.").
  if (left.endsWith(",") && right.startsWith(".")) {
    left = left.replace(/,$/, "");
  }
  // Punctuation duplicated directly by the splice: drop exactly one copy
  // (one, not the whole run, so an adjacent ellipsis keeps its dots).
  const lc = left.slice(-1);
  const rc = right.charAt(0);
  if ((lc === "." && rc === ".") || (lc === "," && rc === ",")) {
    right = right.slice(1);
  }
  return left + right;
}

function middleHasWords(middle: string): boolean {
  return /[\p{L}\p{N}]/u.test(middle);
}

export function applyDelete(
  text: string,
  tokens: WordToken[],
  targetStartId: string,
  targetEndId: string,
): string | null {
  const byId = indexById(tokens);
  const r = getRange(byId, targetStartId, targetEndId);
  if (!r) return null;
  const tS = tokens[r.si].start;
  const tE = tokens[r.ei].end;
  if (tS > tE) return null;
  // Punctuation immediately after the deleted span belonged to that span
  // ("Hello, um, world." → "Hello, world.", never "Hello, , world.").
  const right = text.slice(tE).replace(/^[ \t]*[,;:][ \t]*/, "");
  return joinAtEditBoundary(text.slice(0, tS), "", right);
}

export function applyReplaceFromSource(
  text: string,
  tokens: WordToken[],
  targetStartId: string,
  targetEndId: string,
  sourceStartId: string,
  sourceEndId: string,
  cleanupStartId: string,
): string | null {
  const byId = indexById(tokens);
  const t = getRange(byId, targetStartId, targetEndId);
  const s = getRange(byId, sourceStartId, sourceEndId);
  const ci = byId.get(cleanupStartId);
  if (!t || !s || ci === undefined) return null;
  if (ci > s.si) return null;
  if (s.si <= t.ei) return null;
  if (ci <= t.ei) return null;

  const tS = tokens[t.si].start;
  const tE = tokens[t.ei].end;
  const cS = tokens[ci].start;
  const sS = tokens[s.si].start;
  const sE = tokens[s.ei].end;
  if (!(tS <= tE && tE <= cS && cS <= sE && sS <= sE)) return null;

  const replacement = text.slice(sS, sE);
  if (!replacement || !replacement.trim()) return null;
  const prefix = text.slice(0, tS);
  let middle = text.slice(tE, cS);
  // Repair scaffolding between target and cleanup (", ", " ") carries no
  // kept words — drop it. If it carries kept words (" tickets. "), keep it.
  if (!middleHasWords(middle)) middle = "";
  const suffix = text.slice(sE);
  return joinParts([prefix, replacement, middle, suffix]);
}

export function applyFormatBreak(
  text: string,
  tokens: WordToken[],
  targetStartId: string,
  targetEndId: string,
  op: "paragraph" | "line" | "bullet",
): string | null {
  const byId = indexById(tokens);
  const r = getRange(byId, targetStartId, targetEndId);
  if (!r) return null;
  const tS = tokens[r.si].start;
  const tE = tokens[r.ei].end;
  const prefix = text.slice(0, tS).replace(/[ \t]+$/g, "");
  const suffix = text.slice(tE).replace(/^[ \t]+/g, "");
  // The suffix can start with punctuation that belonged to the command
  // itself: a trailing comma/semicolon/colon, or the full stop that ended
  // the spoken sentence ("New paragraph. Hi" → break, not a stray "." at
  // the new paragraph). Only a single dot followed by whitespace or the end
  // of the text is absorbed, so an ellipsis after the command keeps its dots.
  const suffixTrimmed = suffix
    .replace(/^[,;:]\s*/g, "")
    .replace(/^\.(?=\s|$)\s*/, "");

  if (!prefix.trim()) {
    // Command at the very start: no leading break.
    if (op === "bullet") return (`- ${suffixTrimmed}`).trimEnd();
    return suffixTrimmed;
  }
  if (!suffixTrimmed.trim()) {
    return prefix.trimEnd();
  }
  if (op === "paragraph") return `${prefix.trimEnd()}\n\n${suffixTrimmed}`;
  if (op === "line") return `${prefix.trimEnd()}\n${suffixTrimmed}`;
  return `${prefix.trimEnd()}\n- ${suffixTrimmed}`;
}

/**
 * Dispatch a validated JevDecision. Returns the edited text, or null when
 * the decision is keep/invalid (caller must preserve original).
 */
export function applyDecision(
  text: string,
  tokens: WordToken[],
  d: JevDecision,
): string | null {
  const v = validateDecision(tokens, d);
  if (!v.ok) return null;
  switch (d.op.value) {
    case "keep":
      return null;
    case "delete":
      return applyDelete(text, tokens, d.a.value, d.b.value);
    case "replace":
      return applyReplaceFromSource(
        text,
        tokens,
        d.a.value,
        d.b.value,
        d.c.value,
        d.d.value,
        d.e.value,
      );
    case "paragraph":
    case "line":
    case "bullet":
      return applyFormatBreak(
        text,
        tokens,
        d.a.value,
        d.b.value,
        d.op.value,
      );
    default:
      return null;
  }
}
