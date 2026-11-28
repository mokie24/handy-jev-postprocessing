/**
 * Tokenization without changing the text.
 *
 * Uses Intl.Segmenter (word granularity) and keeps only word-like segments.
 * Each token records its exact start/end offsets; editing uses offsets,
 * never string-joining of token texts.
 */
import { formatTokenId, type WordToken } from "./types.js";

// Node 22 always ships Intl.Segmenter; no fallback by design.
const segmenter = new (Intl as any).Segmenter(undefined, { granularity: "word" });

export function tokenize(raw: string): WordToken[] {
  if (!raw) return [];
  const tokens: WordToken[] = [];
  // Intl.Segmenter segment() yields { segment, index, isWordLike }.
  const segments = segmenter.segment(raw) as Iterable<{
    segment: string;
    index: number;
    isWordLike?: boolean;
  }>;
  let n = 0;
  for (const seg of segments) {
    if (!seg.isWordLike) continue;
    const start = seg.index;
    const end = seg.index + seg.segment.length;
    tokens.push({ id: formatTokenId(n), text: seg.segment, start, end });
    n++;
  }
  return tokens;
}

/**
 * Annotated form sent to Jev as state, e.g.
 * "[0]The [1]meeting [2]is".
 * Inserts "[n]" immediately before each word without otherwise modifying
 * the original transcript (punctuation preserved verbatim).
 */
export function toAnnotatedTranscript(raw: string, tokens: WordToken[]): string {
  if (tokens.length === 0) return raw;
  let out = "";
  let pos = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    out += raw.slice(pos, t.start) + `[${i}]` + raw.slice(t.start, t.end);
    pos = t.end;
  }
  out += raw.slice(pos);
  return out;
}

export function indexById(tokens: WordToken[]): Map<string, number> {
  const map = new Map<string, number>();
  tokens.forEach((t, i) => map.set(t.id, i));
  return map;
}
