/**
 * Shared types. Jev decides; code edits. If uncertain, preserve the transcript.
 */

/** A word token with numeric-string ID + exact character offsets into the original string. */
export interface WordToken {
  /** e.g. "3" (index as string; position in the token array) */
  id: string;
  /** surface form as it appears (word characters only, no surrounding punctuation) */
  text: string;
  /** inclusive start offset in the original transcript */
  start: number;
  /** exclusive end offset in the original transcript */
  end: number;
}

export type Operation =
  | "keep"
  | "replace"
  | "delete"
  | "paragraph"
  | "line"
  | "bullet";

/**
 * One Jev decision (all six questions answered in a single Decisions request).
 * Span fields use numeric token IDs ("0" …) or "none".
 */
export interface SelectedValue {
  value: string;
  confidence: number;
  probabilities?: Record<string, number>;
}

export interface JevDecision {
  op: SelectedValue;
  /** a = target start: first token replaced/deleted, or first command token */
  a: SelectedValue;
  /** b = target end: last token of that span */
  b: SelectedValue;
  /** c = replacement source start (replace only) */
  c: SelectedValue;
  /** d = replacement source end (replace only) */
  d: SelectedValue;
  /** e = cleanup start: first token of later repair fragment to remove */
  e: SelectedValue;
  /** Token usage reported by OpenRouter for this decision (if any). */
  usage?: { input_tokens: number; output_tokens: number };
}

export interface ProcessorConfig {
  /** OpenRouter model id, e.g. "typesafe/jev-1.13" */
  model: string;
  /** OpenRouter key, server-side only. Empty = passthrough echo. */
  apiKey: string;
  /** Min operation confidence to apply a non-keep edit. Default 0.8. */
  confidenceThreshold: number;
  /** Min confidence for each span field required by the operation. Default 0.4. */
  spanConfidenceThreshold: number;
  /** Hard cap on repair iterations. Default 3. */
  maxIterations: number;
  /** OpenRouter fetch timeout in ms. Default 8000. */
  requestTimeoutMs: number;
  /** HTTP-Referer sent to OpenRouter (shown on its dashboard). Optional. */
  referer?: string;
}

export interface ProcessResult {
  text: string;
  appliedEdits: number;
  iterations: number;
  stoppedReason: string;
  latencyMs: number;
  lastDecision: JevDecision | null;
  /** Summed OpenRouter usage across this transcript's Jev calls. */
  jevInputTokens: number;
  jevOutputTokens: number;
}

/** Dependency-injected Jev call so tests can run without network. */
export type JevDecideFn = (
  rawTranscript: string,
  tokens: WordToken[],
) => Promise<JevDecision>;

export function formatTokenId(index: number): string {
  return String(index);
}
