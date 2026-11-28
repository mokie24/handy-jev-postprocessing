/**
 * OpenRouter Decisions client for TypeSafe Jev.
 *
 * POST https://openrouter.ai/api/alpha/decisions
 * Body: { model, state: { transcript }, questions }
 * Six `choice` questions are asked in one request; no LLM generates text.
 */
import { z } from "zod";
import { toAnnotatedTranscript } from "./tokenizer.js";
import type { JevDecision, Operation, SelectedValue, WordToken } from "./types.js";

export const DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";

const ChoiceAnswerSchema = z.object({
  type: z.literal("choice"),
  choice: z.string(),
  confidence: z.number().optional(),
  probabilities: z.record(z.string(), z.number()).optional(),
});

const DecisionsResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string(),
  provider: z.string().optional(),
  answers: z.record(
    z.string(),
    z.union([
      ChoiceAnswerSchema,
      z.object({ type: z.string() }).passthrough(),
    ]),
  ),
  usage: z
    .object({
      input_tokens: z.number(),
      output_tokens: z.number(),
      cost: z.number().optional(),
    })
    .optional(),
});

export interface DecideOptions {
  model: string;
  apiKey: string;
  timeoutMs: number;
  referer?: string;
  fetchImpl?: typeof fetch;
}

interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

/**
 * Shared compact criteria object for every span question: bare numeric IDs
 * plus "none", with bare word values (not repeated sentences). Live
 * measurement showed null values leave Jev under-confident on spans
 * (~0.45) and confusing repair markers with replacement starts, while bare
 * words restore confident, correct spans at ~+250 input tokens — still well
 * below the old duplicated-transcript format. The annotated transcript in
 * state carries positions; the values re-ground each ID.
 */
function spanCriteria(tokens: WordToken[]): Record<string, string> {
  const criteria: Record<string, string> = {};
  tokens.forEach((t, i) => {
    criteria[String(i)] = t.text;
  });
  criteria["none"] = "No span.";
  return criteria;
}

export function buildQuestions(tokens: WordToken[]): Record<string, ChoiceQuestion> {
  const criteria = spanCriteria(tokens);
  return {
    op: {
      type: "choice",
      instructions:
        "What single repair/formatting decision fits this transcript? When unsure, choose keep. " +
        "keep = intentional speech, nothing to change. " +
        "replace = later words replace earlier words (e.g. 'Thursday, sorry, Friday'; 'four tickets. No, three.'). " +
        "delete = abandoned false start or filler gone entirely, or for a repeated word ONLY the extra copy. " +
        "paragraph/line/bullet = real spoken formatting command (e.g. 'Project update new paragraph migration is complete.' is a paragraph on 'new paragraph'; but 'The button should display the words new paragraph.' is keep).",
      criteria: {
        keep: "No supported edit; preserve the transcript.",
        replace: "Later transcript words replace earlier words.",
        delete: "Remove abandoned, filler, or accidentally repeated speech.",
        paragraph: "A spoken paragraph-break command.",
        line: "A spoken line-break command.",
        bullet: "A spoken new-bullet command.",
      },
    },
    a: {
      type: "choice",
      instructions:
        "First token of the earlier material to replace/delete, or of a spoken command. Only mark genuinely abandoned material (for a repeated word: the extra copy) or a real command. When the operation is not keep, answer a token ID here — never \"none\".",
      criteria,
    },
    b: {
      type: "choice",
      instructions:
        "Last token of ONLY the earlier material/command — usually the SAME token as the first (repetition: never span both copies). 'none' only when no target exists. Never include other sentence words in the target: neither words after the repair ('at three') nor words between target and repair ('tickets') — they belong to the kept sentence.",
      criteria,
    },
    c: {
      type: "choice",
      instructions:
        "For replace only: first token of the later replacement wording itself — never a repair-marker word like sorry/no/actually (that belongs to e). Must occur AFTER the target. Otherwise \"none\".",
      criteria,
    },
    d: {
      type: "choice",
      instructions:
        "For replace only: last token of ONLY the later replacement wording — usually a SINGLE word; do NOT include trailing words that belong to the rest of the sentence. Otherwise \"none\".",
      criteria,
    },
    e: {
      type: "choice",
      instructions:
        "For replace only: first token of the later repair fragment to remove after copying (e.g. in \"Thursday, sorry, Friday\" cleanup starts at \"sorry\"; if no repair marker, equals the replacement start). Otherwise \"none\".",
      criteria,
    },
  };
}

export function buildRequestBody(
  rawTranscript: string,
  tokens: WordToken[],
  model: string,
): { model: string; state: { transcript: string }; questions: Record<string, ChoiceQuestion> } {
  return {
    model,
    state: { transcript: toAnnotatedTranscript(rawTranscript, tokens) },
    questions: buildQuestions(tokens),
  };
}

function asChoice(
  answers: Record<string, unknown>,
  name: string,
): SelectedValue | null {
  const a = answers[name] as
    | { type?: string; choice?: unknown; confidence?: unknown; probabilities?: unknown }
    | undefined;
  if (!a || a.type !== "choice" || typeof a.choice !== "string") return null;
  const confidence =
    typeof a.confidence === "number" && Number.isFinite(a.confidence)
      ? a.confidence
      : 0;
  const probabilities =
    a.probabilities && typeof a.probabilities === "object"
      ? (a.probabilities as Record<string, number>)
      : undefined;
  return { value: a.choice, confidence, probabilities };
}

const VALID_OPS: Operation[] = [
  "keep",
  "replace",
  "delete",
  "paragraph",
  "line",
  "bullet",
];

/**
 * One Jev Decisions request. Throws on network/timeout/malformed output —
 * the processor must catch and fall back to the original transcript.
 */
export async function decideWithJev(
  rawTranscript: string,
  tokens: WordToken[],
  opts: DecideOptions,
): Promise<JevDecision> {
  if (!opts.apiKey) throw new Error("missing OPENROUTER_API_KEY");
  const body = buildRequestBody(rawTranscript, tokens, opts.model);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  let res: Response;
  try {
    res = await (opts.fetchImpl ?? fetch)(DECISIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": opts.referer ?? "http://127.0.0.1:11434/",
        "X-Title": "handy-jev-postprocessing",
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
  const json: unknown = await res.json();
  const parsed = DecisionsResponseSchema.safeParse(json);
  if (!parsed.success) throw new Error("malformed decisions response");

  const answers = parsed.data.answers as Record<string, unknown>;
  const op = asChoice(answers, "op");
  if (!op || !VALID_OPS.includes(op.value as Operation)) {
    throw new Error("malformed operation answer");
  }
  const a = asChoice(answers, "a");
  const b = asChoice(answers, "b");
  const c = asChoice(answers, "c");
  const d = asChoice(answers, "d");
  const e = asChoice(answers, "e");
  if (!a || !b || !c || !d || !e) {
    throw new Error("malformed span answers");
  }
  return {
    op,
    a,
    b,
    c,
    d,
    e,
    usage: parsed.data.usage
      ? {
          input_tokens: parsed.data.usage.input_tokens,
          output_tokens: parsed.data.usage.output_tokens,
        }
      : undefined,
  };
}
