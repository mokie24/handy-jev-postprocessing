/**
 * Token-role labeling resolver prototype (alongside the span baseline and
 * the candidate resolver).
 *
 * One Choice per token, all in a single request:
 *   K = keep in place
 *   D = remove (abandoned, filler, repeated, or replaced wording)
 *   M = repair wording, moved to where the first removed word was
 *   P/L/B = part of a spoken paragraph/line/bullet command
 *
 * Code enforces structure (contiguous M after the first D, contiguous
 * single-kind format spans, no mixtures) and performs the edit with exact
 * offsets. Only the first edit event is labeled per pass; the loop
 * (≤ maxIterations) handles the rest. Malformed/low-confidence/non-K
 * patterns → original text.
 */
import type { DecideOptions } from "./openrouter.js";
import { toAnnotatedTranscript, tokenize } from "./tokenizer.js";
import { applyFormatBreak, joinParts } from "./editor.js";
import { postDecisions } from "./resolver.js";
import type { ProcessorConfig, WordToken } from "./types.js";

export type Role = "K" | "D" | "M" | "P" | "L" | "B";

const ROLES: Role[] = ["K", "D", "M", "P", "L", "B"];

const ROLE_CRITERIA: Record<string, string> = {
  K: "Keep the word where it is.",
  D: "Remove the word: abandoned, filler, repeated, or replaced.",
  M: "Repair wording: goes where the first removed word was.",
  P: "Part of a spoken new-paragraph command.",
  L: "Part of a spoken new-line command.",
  B: "Part of a spoken new-bullet command.",
};

function roleInstructions(index: number, word: string): string {
  return (
    `What is the role of [${index}]${word} in the first dictation edit? ` +
    `Label only the first self-correction, repetition, or formatting command; ` +
    `anything from a later one is K.`
  );
}

export function buildRoleQuestions(
  tokens: WordToken[],
): Record<string, { type: "choice"; instructions: string; criteria: Record<string, string> }> {
  const questions: Record<string, { type: "choice"; instructions: string; criteria: Record<string, string> }> = {};
  tokens.forEach((t, i) => {
    questions[`r${i}`] = { type: "choice", instructions: roleInstructions(i, t.text), criteria: ROLE_CRITERIA };
  });
  return questions;
}

export interface RoleAnswer {
  role: Role;
  confidence: number;
}

export function parseRoleAnswers(
  answers: Record<string, { choice?: string; confidence?: number }>,
  tokenCount: number,
): RoleAnswer[] | null {
  const out: RoleAnswer[] = [];
  for (let i = 0; i < tokenCount; i++) {
    const a = answers[`r${i}`];
    if (!a || typeof a.choice !== "string" || !(ROLES as string[]).includes(a.choice)) return null;
    out.push({
      role: a.choice as Role,
      confidence: typeof a.confidence === "number" && Number.isFinite(a.confidence) ? a.confidence : 0,
    });
  }
  return out;
}

export type RoleEdit =
  | { kind: "keep" }
  | { kind: "delete"; del: number[] }
  | { kind: "replace"; firstD: number; mStart: number; mEnd: number; del: number[] }
  | { kind: "format"; fmt: "paragraph" | "line" | "bullet"; start: number; end: number };

/**
 * Validate a role labeling into an executable edit, or null (→ keep).
 * Accepted shapes: all K; D-only deletion; D + one contiguous M span
 * after the first D; one contiguous single-kind P/L/B span with no D/M.
 */
export function interpretRoles(tokens: WordToken[], answers: RoleAnswer[]): RoleEdit | null {
  if (answers.length !== tokens.length) return null;
  const d: number[] = [];
  const m: number[] = [];
  const f: { idx: number; role: Role }[] = [];
  answers.forEach((a, i) => {
    if (a.role === "D") d.push(i);
    else if (a.role === "M") m.push(i);
    else if (a.role !== "K") f.push({ idx: i, role: a.role });
  });

  if (d.length === 0 && m.length === 0 && f.length === 0) return { kind: "keep" };

  // Formatting: contiguous, single kind, nothing else.
  if (f.length > 0) {
    if (d.length > 0 || m.length > 0) return null;
    const kind = f[0].role;
    if (!f.every((x) => x.role === kind)) return null;
    for (let k = 1; k < f.length; k++) {
      if (f[k].idx !== f[k - 1].idx + 1) return null;
    }
    const fmt = kind === "P" ? "paragraph" : kind === "L" ? "line" : "bullet";
    return { kind: "format", fmt, start: f[0].idx, end: f[f.length - 1].idx };
  }

  if (m.length > 0) {
    if (d.length === 0) return null; // M without D
    for (let k = 1; k < m.length; k++) {
      if (m[k] !== m[k - 1] + 1) return null; // disconnected M spans
    }
    const firstD = Math.min(...d);
    if (m[0] <= firstD) return null; // inverted repair
    return { kind: "replace", firstD, mStart: m[0], mEnd: m[m.length - 1], del: d };
  }

  // Deletion only: never erase every copy of a repeated word (mirror of
  // the editor's repetition veto).
  const survivors = tokens.filter((t, i) => !d.includes(i)).map((t) => t.text.toLowerCase());
  const deleted = d.map((i) => tokens[i].text.toLowerCase());
  if (deleted.length > 0 && deleted.every((w) => w === deleted[0]) && !survivors.includes(deleted[0])) {
    return null;
  }
  return { kind: "delete", del: d };
}

/** Apply a validated RoleEdit with exact offsets; seam-joined. */
export function applyRoles(raw: string, tokens: WordToken[], edit: RoleEdit): string | null {
  if (edit.kind === "keep") return null;
  if (edit.kind === "format") {
    return applyFormatBreak(raw, tokens, String(edit.start), String(edit.end), edit.fmt);
  }
  if (edit.kind === "delete") {
    const delSet = new Set(edit.del);
    const pieces: string[] = [];
    let cur = 0;
    tokens.forEach((t, i) => {
      if (delSet.has(i)) {
        pieces.push(raw.slice(cur, t.start));
        cur = t.end;
      }
    });
    pieces.push(raw.slice(cur));
    return joinParts(pieces);
  }
  // Replace: prefix + moved + middle-minus-D + suffix-minus-D. Middle is
  // the target→repair gap: drop wordless scaffolding pieces (", ", " ")
  // but keep pieces with kept words (" tickets. "). Suffix is kept
  // sentence — never dropped.
  const delSet = new Set(edit.del);
  const moved = raw.slice(tokens[edit.mStart].start, tokens[edit.mEnd].end);
  const middle: string[] = [];
  {
    let cur = tokens[edit.firstD].end;
    for (let i = edit.firstD + 1; i < edit.mStart; i++) {
      if (delSet.has(i)) {
        middle.push(raw.slice(cur, tokens[i].start));
        cur = tokens[i].end;
      }
    }
    middle.push(raw.slice(cur, tokens[edit.mStart].start));
  }
  const keptMiddle = middle.filter((p) => /[\p{L}\p{N}]/u.test(p));
  const suffix: string[] = [];
  {
    let cur = tokens[edit.mEnd].end;
    for (let i = edit.mEnd + 1; i < tokens.length; i++) {
      if (delSet.has(i)) {
        suffix.push(raw.slice(cur, tokens[i].start));
        cur = tokens[i].end;
      }
    }
    suffix.push(raw.slice(cur));
  }
  return joinParts([raw.slice(0, tokens[edit.firstD].start), moved, ...keptMiddle, ...suffix]);
}

export interface RolesResult {
  text: string;
  appliedEdits: number;
  /** total Jev requests (one per pass, each carrying n questions) */
  jevCalls: number;
  stoppedReason: string;
  latencyMs: number;
  jevInputTokens: number;
  jevOutputTokens: number;
}

/** Token-role routing: n role questions per pass, ≤ maxIterations passes. */
export async function resolveRoles(raw: string, opts: ProcessorConfig): Promise<RolesResult> {
  const start = Date.now();
  const decide: DecideOptions = {
    model: opts.model,
    apiKey: opts.apiKey,
    timeoutMs: opts.requestTimeoutMs,
    referer: opts.referer,
  };
  let current = raw;
  let appliedEdits = 0;
  let jevCalls = 0;
  let stoppedReason = "keep";
  let jevInputTokens = 0;
  let jevOutputTokens = 0;

  try {
    if (!opts.apiKey) {
      return { text: raw, appliedEdits: 0, jevCalls: 0, stoppedReason: "no key", latencyMs: 0, jevInputTokens: 0, jevOutputTokens: 0 };
    }
    const cap = Math.max(1, Math.min(10, opts.maxIterations));
    for (let i = 0; i < cap; i++) {
      if (!current.trim()) { stoppedReason = "empty"; break; }
      const tokens = tokenize(current);
      if (tokens.length === 0) { stoppedReason = "no tokens"; break; }
      const transcript = toAnnotatedTranscript(current, tokens);
      const outcome = await postDecisions(transcript, buildRoleQuestions(tokens), decide);
      jevCalls++;
      jevInputTokens += outcome.inputTokens;
      jevOutputTokens += outcome.outputTokens;

      const answers = parseRoleAnswers(outcome.answers, tokens.length);
      if (!answers) { stoppedReason = "malformed roles"; break; }
      // Confidence gate: every non-K token involved in the edit.
      const weak = answers.find((a) =>
        a.role !== "K" && (!Number.isFinite(a.confidence) || a.confidence < opts.spanConfidenceThreshold),
      );
      if (weak) {
        stoppedReason = `low role confidence ${weak.confidence}`;
        break;
      }
      const edit = interpretRoles(tokens, answers);
      if (!edit || edit.kind === "keep") {
        stoppedReason = !edit ? "invalid roles" : "keep";
        break;
      }
      const edited = applyRoles(current, tokens, edit);
      if (edited === null || edited === current) {
        stoppedReason = "edit no-op";
        break;
      }
      current = edited;
      appliedEdits++;
      stoppedReason = "applied";
    }
  } catch (e) {
    current = raw;
    stoppedReason = `error: ${(e as Error).message}`;
  }

  return {
    text: current,
    appliedEdits,
    jevCalls,
    stoppedReason,
    latencyMs: Date.now() - start,
    jevInputTokens,
    jevOutputTokens,
  };
}
