/**
 * Deterministic edit-candidate generation for the candidate resolver.
 *
 * No AI here: code enumerates small, fully-valid edit possibilities from
 * the raw transcript (repair cues, repetitions, fillers, formatting
 * phrases, markerless pairs). Jev then picks ONE candidate — or keep —
 * in a single Choice call. Generating candidates never edits anything;
 * the veto direction is preserved (code proposes, Jev disposes).
 */
import type { JevDecision, WordToken } from "./types.js";

export type BreakKind = "paragraph" | "line" | "bullet";

export type CandidateKind = "replace" | "delete" | BreakKind;

/** Cap on edit candidates offered to Jev per Choice call (plus keep). */
export const MAX_CANDIDATES = 12;

export interface RawCandidate {
  kind: CandidateKind;
  /** target span, token indices */
  a: number;
  b: number;
  /** source span, token indices (-1 when unused) */
  c: number;
  d: number;
  /** cleanup start, token index (-1 when unused) */
  e: number;
  /** description subject override, e.g. 'first "I"' (else the slice text) */
  label?: string;
}

export interface EditCandidate extends RawCandidate {
  /** "A".."L" ("K" is reserved for keep in the Choice call) */
  key: string;
  /** compact human-readable description, e.g. `replace "four" with "three"; remove "No,"` */
  description: string;
}

/** Single-word cues (lowercased); multi-word cues as token arrays. */
const REPAIR_CUES: string[][] = [
  ["sorry"],
  ["no"],
  ["actually"],
  ["i", "mean"],
  ["rather"],
  ["instead"],
];

const FILLERS = new Set(["um", "uh", "er", "ah", "hmm"]);

/** Spoken formatting commands (lowercased) and the break each one produces. */
const FORMAT_PHRASES: { words: string[]; kind: BreakKind }[] = [
  { words: ["new", "paragraph"], kind: "paragraph" },
  { words: ["new", "line"], kind: "line" },
  { words: ["new", "bullet"], kind: "bullet" },
  { words: ["bullet", "point"], kind: "bullet" },
];

/**
 * Function words that can belong to a replaced noun phrase ("at Thursday").
 * Deliberately excludes "to"/"of"/"with": they also introduce infinitives
 * and modifiers, where folding them into the target would corrupt the
 * sentence instead of cleaning a dangling preposition.
 */
const TARGET_PREPOSITIONS = new Set(["at", "on", "in", "for", "from"]);

interface Span {
  start: number;
  end: number;
}

function lowered(tokens: WordToken[]): string[] {
  return tokens.map((t) => t.text.toLowerCase());
}

/** All spans where a cue phrase occurs. */
export function findCueSpans(tokens: WordToken[], cue: string[]): Span[] {
  const low = lowered(tokens);
  const out: Span[] = [];
  for (let i = 0; i + cue.length - 1 < low.length; i++) {
    if (cue.every((w, k) => low[i + k] === w)) {
      out.push({ start: i, end: i + cue.length - 1 });
    }
  }
  return out;
}

export function allRepairCueSpans(tokens: WordToken[]): Span[] {
  const out: Span[] = [];
  for (const cue of REPAIR_CUES) out.push(...findCueSpans(tokens, cue));
  return out.sort((x, y) => x.start - y.start);
}

/**
 * Repair replacements around each cue: nearby single-token targets before
 * the cue × nearby single-token sources after it, cleanup at the cue.
 * Nearest-first ordering; bounded per cue. One extra option folds a
 * preceding function word into the target ("at Thursday, sorry, Friday"),
 * so Jev can pick the grammatical form instead of leaving a dangling
 * preposition behind — the generator only offers it, Jev still decides.
 */
export function genCueRepairs(tokens: WordToken[]): RawCandidate[] {
  const out: RawCandidate[] = [];
  for (const cue of allRepairCueSpans(tokens)) {
    const targets = [cue.start - 1, cue.start - 2, cue.start - 3].filter((t) => t >= 0);
    const sources = [cue.end + 1, cue.end + 2].filter((s) => s < tokens.length);
    let added = 0;
    for (const t of targets) {
      for (const s of sources) {
        if (added >= 4) break;
        out.push({ kind: "replace", a: t, b: t, c: s, d: s, e: cue.start });
        added++;
      }
    }
    const nearest = cue.start - 1;
    if (
      nearest >= 1 &&
      sources.length > 0 &&
      TARGET_PREPOSITIONS.has(tokens[nearest - 1].text.toLowerCase())
    ) {
      out.push({ kind: "replace", a: nearest - 1, b: nearest, c: sources[0], d: sources[0], e: cue.start });
    }
  }
  return out;
}

/** Deletions of the cue itself and cue + next token. */
export function genCueDeletions(tokens: WordToken[]): RawCandidate[] {
  const out: RawCandidate[] = [];
  for (const cue of allRepairCueSpans(tokens)) {
    out.push({ kind: "delete", a: cue.start, b: cue.end, c: -1, d: -1, e: -1 });
    if (cue.end + 1 < tokens.length) {
      out.push({ kind: "delete", a: cue.start, b: cue.end + 1, c: -1, d: -1, e: -1 });
    }
  }
  return out;
}

/** Adjacent repetitions: delete either copy (labels disambiguate). */
export function genRepetitions(tokens: WordToken[]): RawCandidate[] {
  const low = lowered(tokens);
  const out: RawCandidate[] = [];
  for (let i = 0; i + 1 < low.length; i++) {
    if (low[i] === low[i + 1]) {
      const word = tokens[i].text;
      out.push({ kind: "delete", a: i, b: i, c: -1, d: -1, e: -1, label: `first "${word}"` });
      out.push({ kind: "delete", a: i + 1, b: i + 1, c: -1, d: -1, e: -1, label: `second "${word}"` });
    }
  }
  return out;
}

/** Filler-word deletions. */
export function genFillers(tokens: WordToken[]): RawCandidate[] {
  const low = lowered(tokens);
  const out: RawCandidate[] = [];
  low.forEach((w, i) => {
    if (FILLERS.has(w)) out.push({ kind: "delete", a: i, b: i, c: -1, d: -1, e: -1 });
  });
  return out;
}

/**
 * Markerless fallback: single-token target → nearby single-token source
 * pairs (window ≤ 3). Used only when the classifier says replace but no
 * cue fired. Adjacent pairs first (most plausible), later positions break
 * ties; bounded to 8 so the cap cannot cut off the obvious neighbor.
 */
export function genMarkerless(tokens: WordToken[]): RawCandidate[] {
  const out: RawCandidate[] = [];
  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j < Math.min(i + 4, tokens.length); j++) {
      out.push({ kind: "replace", a: i, b: i, c: j, d: j, e: j });
    }
  }
  out.sort((x, y) => (x.c - x.a) - (y.c - y.a) || y.c - x.c);
  return out.slice(0, 8);
}

/**
 * Spoken formatting commands become break candidates. The phrase span is
 * replaced by the fixed break string in the editor; no wording is generated.
 */
export function genFormats(tokens: WordToken[]): RawCandidate[] {
  const out: RawCandidate[] = [];
  for (const phrase of FORMAT_PHRASES) {
    for (const span of findCueSpans(tokens, phrase.words)) {
      out.push({ kind: phrase.kind, a: span.start, b: span.end, c: -1, d: -1, e: -1 });
    }
  }
  return out;
}

const BREAK_NAMES: Record<BreakKind, string> = {
  paragraph: "paragraph break",
  line: "line break",
  bullet: "new bullet",
};

function sliceText(raw: string, tokens: WordToken[], from: number, to: number): string {
  return raw.slice(tokens[from].start, tokens[to].end);
}

/**
 * Assign keys ("A"..) + human-readable descriptions, truncate to cap.
 * Descriptions quote transcript words — never opaque index tuples.
 */
export function finalize(
  raw: string,
  tokens: WordToken[],
  raws: RawCandidate[],
  cap = MAX_CANDIDATES,
): EditCandidate[] {
  return raws.slice(0, cap).map((r, i) => {
    let description: string;
    if (r.kind === "replace") {
      description = `replace "${sliceText(raw, tokens, r.a, r.b)}" with "${sliceText(raw, tokens, r.c, r.d)}"`;
      if (r.e >= 0 && r.e < r.c) {
        const removal = raw.slice(tokens[r.e].start, tokens[r.c].start).trim();
        if (removal) description += `; remove "${removal}"`;
      }
    } else if (r.kind === "delete") {
      description = r.label ? `delete ${r.label}` : `delete "${sliceText(raw, tokens, r.a, r.b)}"`;
    } else {
      description = `replace "${sliceText(raw, tokens, r.a, r.b)}" with ${BREAK_NAMES[r.kind]}`;
    }
    return { ...r, key: String.fromCharCode(65 + i), description };
  });
}

/**
 * Convert a candidate into a JevDecision at confidence 1 so the existing
 * validateDecision + applyDecision path (offsets, vetoes) is reused as-is.
 */
import { applyDecision, validateDecision } from "./editor.js";
export function candidateToDecision(c: EditCandidate): JevDecision {
  const span = (v: number) =>
    v < 0 ? { value: "none", confidence: 1 } : { value: String(v), confidence: 1 };
  return {
    op: { value: c.kind, confidence: 1 },
    a: span(c.a),
    b: span(c.b),
    c: span(c.c),
    d: span(c.d),
    e: span(c.e),
  };
}
