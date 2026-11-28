/**
 * Candidate resolver prototype (alongside the op+a/b/c/d/e baseline).
 *
 * Two routings over the same deterministic candidates:
 * - two-call: tiny classifier (keep/replace/delete/format) → targeted
 *   generation → ONE Choice over K/A/B/… → apply.
 * - one-call: generate everything, single Choice, apply.
 *
 * Both loop up to maxIterations so multi-repair transcripts still work.
 * Every offered option is pre-valid; Jev only selects. Malformed or
 * keep answers → original text.
 */
import { z } from "zod";
import { DECISIONS_URL, type DecideOptions } from "./openrouter.js";
import { toAnnotatedTranscript, tokenize } from "./tokenizer.js";
import { applyDecision, validateDecision } from "./editor.js";
import {
  MAX_CANDIDATES,
  candidateToDecision,
  finalize,
  genCueDeletions,
  genCueRepairs,
  genFillers,
  genFormats,
  genMarkerless,
  genRepetitions,
  type EditCandidate,
  type RawCandidate,
} from "./candidates.js";
import type { ProcessorConfig, WordToken } from "./types.js";

const ChoiceAnswerSchema = z.object({
  type: z.literal("choice"),
  choice: z.string(),
  confidence: z.number().optional(),
  probabilities: z.record(z.string(), z.number()).optional(),
});

const ResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string(),
  provider: z.string().optional(),
  answers: z.record(
    z.string(),
    z.union([ChoiceAnswerSchema, z.object({ type: z.string() }).passthrough()]),
  ),
  usage: z
    .object({
      input_tokens: z.number(),
      output_tokens: z.number(),
      cost: z.number().optional(),
    })
    .optional(),
});

export interface ChoiceResult {
  choice: string;
  confidence: number;
  inputTokens: number;
  outputTokens: number;
}

export interface DecisionsOutcome {
  answers: Record<string, { choice?: string; confidence?: number; probabilities?: Record<string, number> }>;
  inputTokens: number;
  outputTokens: number;
}

/** Shared Decisions POST: one request, any number of Choice questions. */
export async function postDecisions(
  transcript: string,
  questions: Record<string, { type: "choice"; instructions: string; criteria: Record<string, string> }>,
  opts: DecideOptions,
): Promise<DecisionsOutcome> {
  if (!opts.apiKey) throw new Error("missing OPENROUTER_API_KEY");
  const body = { model: opts.model, state: { transcript }, questions };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  let res: Response;
  try {
    res = await fetch(DECISIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": opts.referer ?? "http://127.0.0.1:11434/",
        "X-Title": "handy-jev-postprocessing-candidates",
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    throw new Error(`openrouter fetch failed: ${(e as Error).message}`);
  }
  clearTimeout(timer);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`openrouter ${res.status}: ${text.slice(0, 300)}`);
  }
  const parsed = ResponseSchema.safeParse(await res.json());
  if (!parsed.success) throw new Error("malformed decisions response");
  const answers: DecisionsOutcome["answers"] = {};
  for (const [k, v] of Object.entries(parsed.data.answers)) {
    const a = v as { choice?: unknown; confidence?: unknown; probabilities?: unknown };
    answers[k] = {
      choice: typeof a.choice === "string" ? a.choice : undefined,
      confidence: typeof a.confidence === "number" ? a.confidence : undefined,
      probabilities:
        a.probabilities && typeof a.probabilities === "object"
          ? (a.probabilities as Record<string, number>)
          : undefined,
    };
  }
  return {
    answers,
    inputTokens: parsed.data.usage?.input_tokens ?? 0,
    outputTokens: parsed.data.usage?.output_tokens ?? 0,
  };
}

async function callChoice(
  transcript: string,
  qid: string,
  instructions: string,
  criteria: Record<string, string>,
  opts: DecideOptions,
): Promise<ChoiceResult> {
  const outcome = await postDecisions(transcript, { [qid]: { type: "choice", instructions, criteria } }, opts);
  const a = outcome.answers[qid];
  if (!a || typeof a.choice !== "string") throw new Error("malformed choice answer");
  return {
    choice: a.choice,
    confidence: typeof a.confidence === "number" && Number.isFinite(a.confidence) ? a.confidence : 0,
    inputTokens: outcome.inputTokens,
    outputTokens: outcome.outputTokens,
  };
}

const CLASSIFY_INSTRUCTIONS =
  "Does the speaker correct or replace earlier words (replace), abandon filler or repeat speech (delete), " +
  "dictate a formatting command (format), or speak intentionally with nothing to change (keep)? " +
  "When unsure, choose keep.";

const CLASSIFY_CRITERIA: Record<string, string> = {
  keep: "Intentional speech, nothing to change.",
  replace: "Later words replace earlier words.",
  delete: "Abandoned, filler, or repeated speech should disappear.",
  format: "A spoken paragraph, line, or bullet command.",
};

const CHOOSE_INSTRUCTIONS =
  "Which edit best represents the speaker's final intended dictation? Choose K to leave the transcript unchanged.";

function toDecideOptions(opts: ProcessorConfig): DecideOptions {
  return {
    model: opts.model,
    apiKey: opts.apiKey,
    timeoutMs: opts.requestTimeoutMs,
    referer: opts.referer,
  };
}

function applyCandidate(
  text: string,
  tokens: WordToken[],
  cand: EditCandidate,
): string | null {
  const d = candidateToDecision(cand);
  if (!validateDecision(tokens, d).ok) return null;
  return applyDecision(text, tokens, d);
}

function routedRaws(route: string, tokens: WordToken[]): RawCandidate[] {
  if (route === "replace") {
    const repairs = genCueRepairs(tokens);
    return repairs.length > 0 ? repairs : genMarkerless(tokens);
  }
  if (route === "delete") {
    return [...genRepetitions(tokens), ...genFillers(tokens), ...genCueDeletions(tokens)];
  }
  if (route === "format") return genFormats(tokens);
  return [];
}

function allRaws(tokens: WordToken[]): RawCandidate[] {
  const repairs = genCueRepairs(tokens);
  return [
    ...repairs,
    ...genCueDeletions(tokens),
    ...genRepetitions(tokens),
    ...genFillers(tokens),
    ...genFormats(tokens),
    ...(repairs.length === 0 ? genMarkerless(tokens) : []),
  ];
}

export interface ResolverResult {
  text: string;
  appliedEdits: number;
  /** total Jev calls (classifier + choice) */
  jevCalls: number;
  candidatesOffered: number;
  stoppedReason: string;
  latencyMs: number;
  jevInputTokens: number;
  jevOutputTokens: number;
}

async function runResolver(
  raw: string,
  opts: ProcessorConfig,
  twoCall: boolean,
): Promise<ResolverResult> {
  const start = Date.now();
  const decide = toDecideOptions(opts);
  let current = raw;
  let appliedEdits = 0;
  let jevCalls = 0;
  let candidatesOffered = 0;
  let stoppedReason = "keep";
  let jevInputTokens = 0;
  let jevOutputTokens = 0;

  try {
    if (!opts.apiKey) return emptyResult(raw, start);
    const cap = Math.max(1, Math.min(10, opts.maxIterations));
    for (let i = 0; i < cap; i++) {
      if (!current.trim()) { stoppedReason = "empty"; break; }
      const tokens = tokenize(current);
      if (tokens.length === 0) { stoppedReason = "no tokens"; break; }
      const transcript = toAnnotatedTranscript(current, tokens);

      let raws: RawCandidate[];
      if (twoCall) {
        const cls = await callChoice(transcript, "route", CLASSIFY_INSTRUCTIONS, CLASSIFY_CRITERIA, decide);
        jevCalls++;
        jevInputTokens += cls.inputTokens;
        jevOutputTokens += cls.outputTokens;
        if (cls.choice === "keep" || cls.confidence < opts.confidenceThreshold) {
          stoppedReason = cls.choice === "keep" ? "keep" : `low route confidence ${cls.confidence}`;
          break;
        }
        raws = routedRaws(cls.choice, tokens);
        if (raws.length === 0) { stoppedReason = `no candidates for ${cls.choice}`; break; }
      } else {
        raws = allRaws(tokens);
        if (raws.length === 0) { stoppedReason = "no candidates"; break; }
      }

      const cands = finalize(current, tokens, raws, MAX_CANDIDATES);
      const criteria: Record<string, string> = { K: "Keep the transcript unchanged." };
      for (const c of cands) criteria[c.key] = c.description;
      const pick = await callChoice(transcript, "edit", CHOOSE_INSTRUCTIONS, criteria, decide);
      jevCalls++;
      jevInputTokens += pick.inputTokens;
      jevOutputTokens += pick.outputTokens;
      candidatesOffered += cands.length;

      const selected = cands.find((c) => c.key === pick.choice);
      if (!selected) {
        stoppedReason = pick.choice === "K" ? "keep" : `unknown choice ${pick.choice}`;
        break;
      }
      const edited = applyCandidate(current, tokens, selected);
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
    candidatesOffered,
    stoppedReason,
    latencyMs: Date.now() - start,
    jevInputTokens,
    jevOutputTokens,
  };
}

function emptyResult(raw: string, start: number): ResolverResult {
  return {
    text: raw,
    appliedEdits: 0,
    jevCalls: 0,
    candidatesOffered: 0,
    stoppedReason: "no key",
    latencyMs: Date.now() - start,
    jevInputTokens: 0,
    jevOutputTokens: 0,
  };
}

/** Two-call routing: classifier → targeted candidates → one Choice. */
export function resolveTwoCall(raw: string, opts: ProcessorConfig): Promise<ResolverResult> {
  return runResolver(raw, opts, true);
}

/** One-call routing: all candidates → single Choice. */
export function resolveOneCall(raw: string, opts: ProcessorConfig): Promise<ResolverResult> {
  return runResolver(raw, opts, false);
}
