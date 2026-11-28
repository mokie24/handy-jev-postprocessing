# AGENTS.md — handy-jev-postprocessing

Local macOS service: Handy Custom post-processing → Jev (OpenRouter Decisions API) → deterministic edit.

## Key design rule (never violate)

- **Jev decides which existing text means what. Code performs the edit. If uncertain, preserve the transcript.**
- Jev (`typesafe/jev-1.13`) is the ONLY AI model. Never use another LLM to generate candidates or corrected text.
- Never reconstruct transcripts by joining token strings. Edit via exact `start/end` char offsets.
- Never add rules like `if text contains "sorry": delete`. Jev decides from context.
- Never leak `OPENROUTER_API_KEY` (server-side only, never to Handy, never in logs/responses).
- Failure at any point → return the original transcript (Handy stays usable).

## Stack / layout

- Node.js 22+, TypeScript, Fastify, Zod, native `fetch`, `Intl.Segmenter`, Vitest. Keep it small.
- `src/server.ts` — Handy-compatible API (`GET /v1/models`, `POST /v1/chat/completions`), binds `127.0.0.1` only.
- `src/tokenizer.ts` — word tokens `{id, text, start, end}` (numeric-string IDs) + `[n]`-annotated transcript.
- `src/openrouter.ts` — one Decisions request (`transcript`, `op/a/b/c/d/e`).
- `src/editor.ts` — deterministic `delete` / `replace` / `paragraph|line|bullet` + validation + seam-only join.
- `src/processor.ts` — single-decision loop, split confidence gates, ≤ 3 iterations (span baseline; kept for comparison via `npm run eval:live`).
- `src/candidates.ts` — deterministic edit-candidate enumeration (repair cues, repetitions, fillers, format phrases, markerless pairs, plus one preposition-folded target per cue so a dangling `at`/`on` can be repaired) + human-readable descriptions.
- `src/resolver.ts` — production path: one-call candidate Choice (`resolveOneCall`) + two-call classifier variant (`resolveTwoCall`); loops ≤ 3 iterations.
- `src/types.ts`, `src/config.ts` — shared types + hardcoded constants.
- `test/fixtures.json` — 23 fixtures (corrections incl. ellipsis/Unicode, formats, negatives, unsupported-style).
- `test/helpers.ts` — shared `idOf` / `d` / `sel` / `idealMock` (no duplication across test files).
- `test/editor.test.ts` — offset editing. `test/processor.test.ts` — mocked-Jev integration. `test/server.test.ts` — Handy shape. `test/metrics.test.ts` — accuracy / false-changes / missed / latency.
- `test/candidates.test.ts` — candidate generation + offset application (no network).
- `scripts/eval-live.ts` — real-Jev evaluation (`npm run eval:live`, never in `npm test`).
- `scripts/eval-candidates.ts` — live baseline vs one-call vs two-call (`npm run eval:candidates`, never in `npm test`).

## Commands

```bash
cp .env.example .env   # set OPENROUTER_API_KEY
npm install
npm run typecheck      # tsc --noEmit
npm test               # vitest run (94 tests)
npm run build          # tsc → dist/
npm start              # node dist/src/server.js (127.0.0.1:11434)
npm run dev            # tsx --watch src/server.ts
npm run eval           # fixture metrics (false changes must be 0)
npm run eval:live      # real Jev over fixtures: accuracy, tokens, latency, cost (needs key)
npm run eval:candidates  # live baseline vs one-call vs two-call candidate resolver (needs key)
```

Smoke (no key = passthrough echo, i.e. implementation-order step 2):

```bash
curl -s http://127.0.0.1:11434/v1/models
curl -s http://127.0.0.1:11434/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"jev-dictation","messages":[{"role":"user","content":"The meeting is Thursday, sorry, Friday at three."}]}'
```

## Config (hardcoded in `src/config.ts` — no env flags by design)

Port `11434`, model `typesafe/jev-1.13`, operation confidence threshold `0.8`,
span confidence threshold `0.4` (split gates — spans are correct but modestly
confident with compact criteria; calibrated live, see cost-control note),
max `3` repair iterations, `8000`ms OpenRouter timeout.
The only env var is `OPENROUTER_API_KEY` (empty → passthrough echo),
server-side only. Retune by editing the constants + fixtures, never flags.

## Handy configuration (do not modify Handy itself)

- Base URL: `http://127.0.0.1:11434/v1`, Model: `jev-dictation`, Prompt: any standard template (`${output}`-only also works).
- The service extracts the last user message; if it wraps dictation in `<transcript>...</transcript>` tags, only the inner text is processed — instruction wrappers are ignored, never treated as dictation.
- Response shape: `{choices:[{message:{role:"assistant",content},finish_reason:"stop"}]}`.

## Editing semantics (src/editor.ts)

- `keep`/invalid/low-confidence → `null` → preserve original.
- `delete`: remove `a..b` offsets, then clean only the edit seam via `joinAtEditBoundary` (duplicate spaces, space-before-punct, directly-duplicated `..`/`,,` at the junction, a comma left before a full stop, and the `,;:` that directly followed the deleted span) — never global regexes, so `Well...` and unrelated punctuation survive.
- `replace`: `replacement = text[c … d]`; replace target span; delete `e … d`; drop the `target→cleanup` gap only when it holds no word chars (repair scaffolding like `", "`), keep it when it holds kept words (like `" tickets. "`). Word test is Unicode-aware (`\p{L}\p{N}`).
- `paragraph`→`"\n\n"`, `line`→`"\n"`, `bullet`→`"\n- "`; trim spaces around the break; no generated capitalization (spec example capitalizes `Migration`, we preserve source case).
- Validation before any edit: IDs exist, `start ≤ end`, source after target, cleanup after target and at/before source, char offsets monotonic, no `none` where required — plus one conservative veto: a `delete` spanning only repeats of one word (e.g. both `I`s in `I I`) is rejected, since a repetition repair must leave one instance. The veto can only *prevent* edits, never create or reinterpret them.

## Jev request (src/openrouter.ts — span baseline)

- `POST https://openrouter.ai/api/alpha/decisions`, `{model, state:{transcript}, questions}`. Transcript appears once, annotated (`[0]The [1]meeting …`); tokenizer keeps exact offsets internally.
- All six questions are `type: "choice"` with short names (`op/a/b/c/d/e`). Span criteria are bare `{id: word, …, none}` — one shared object. Null-valued criteria were tried and reverted: live measurement showed they leave Jev under-confident on spans and confusing repair markers with replacement starts.
- Instructions carry the load-bearing rules (single-token spans, never span both copies, middle/after words like 'tickets'/'at three' are kept sentence, tight source_end, `c` is never a repair marker, non-keep ops never answer `none` for `a`) — cuts here caused live misses, caught by `eval:live` and reverted. Unsupported-style inputs (`Make that more professional.`) have no option and must produce `keep`.
- Parse every answer's `choice` + `confidence` into `SelectedValue` (missing → `0` → gate blocks). Zod-validated; malformed → throw → processor falls back.

## Candidate resolver (src/candidates.ts + src/resolver.ts — production path)

- `server.ts` calls `resolveOneCall`: code enumerates ≤ 12 deterministic, pre-validated edit candidates (repair cues, repetitions, fillers, format phrases, markerless pairs when no cue fired), then ONE Jev Choice (`K` = keep, `A/B/…` = candidates) with human-readable descriptions (`replace "four" with "three"; remove "No,"` — never opaque index tuples, per TypeSafe's semantic-representation guidance). Jev selects; code applies the winner's exact offsets via the same `validateDecision` + `applyDecision` path. Malformed/keep/no-op → original text. Loops ≤ 3 iterations for multi-repair.
- `resolveTwoCall` (classifier → targeted candidates → Choice) is kept for comparison only: it ties the baseline on accuracy while costing an extra round trip.
- Live comparison (`npm run eval:candidates`, 23 fixtures × 2 runs): one-call 22/23, baseline and two-call 21/23, all with `falseChanges = 0`; one-call uses ~650 input tokens/fixture vs ~1750 baseline. The one remaining miss (`new paragraph` span refusal) is a systematic Jev behavior, identical in the span baseline.
- Candidate generation is enumeration, not decision: every trigger only *proposes* options and `K` is always offered, so the "Jev decides, code performs" rule holds — never let a generator apply or prefer an edit on its own.

## Token-role labeling (src/roles.ts — rejected prototype, do not promote)

- Third architecture tested live (`npm run eval:roles`): one Choice per token (`K/D/M/P/L/B` roles, `M` = repair moved to first-`D` position), structure by validation, first-edit-only + ≤ 3 passes. Unit-tested (`test/roles.test.ts`); production untouched.
- Rejected empirically (23 fixtures × 2 runs): 16–18/23 vs one-call 22/23, **one false change** (`new paragraph` as content got a paragraph break), ~3× the input tokens (~1900 vs ~650/fixture), and high run-to-run variance (repairs flip between pass and low-confidence fail at 0.29–0.39). Root causes: per-token index grounding is the weak indirection (the `a=none` pathology reappeared as low-conf `D`/`M`), and `P` fires on quoted content. Elegant theory, unsupported by Jev behavior — do not revisit without a new mechanism, not more wording.

## Cost control (Jev calls are input-token dominated)

Jev 1.13 costs $0.042/M input, $0 output (only 2 Typesafe models exist,
same price — no cheaper swap). Measured live on the production one-call
candidate path: keep ≈ 400–550 in-tokens (~$0.00002), repair ≈ 800–1600 over
2–3 calls (~$0.00005). ~100 dictations/day ≈ $0.10/month. Output tokens are
free, so only input size and call count matter. The Choice call carries the
annotated transcript once plus ≤ 12 one-line candidate descriptions and a
single question — no per-token option sets, no span questions. The
span-baseline wording rules still apply to `src/openrouter.ts` (kept for
comparison): the load-bearing rules (single-token spans, never span both
copies, middle/after words like 'tickets'/'at three' are kept sentence,
tight source_end) must survive any rewording — cuts that dropped the
kept-words rule and the trailing-words rule each caused a live false change,
caught by the fixture batch and reverted. Verify same-decisions live on
fixtures after touching any wording (`npm run eval:live`, `npm run
eval:candidates`).
- `POST /v1/chat/completions` logs one line per request
  (`[chat] chars=… outcome=… iterations=… jevIn=… jevOut=… ms=…`, plus
  `dedup=shared-inflight`) — no transcript content, no key.
  Watch it with `tail -f /tmp/handy-jev-postprocessing.log`.
- Concurrent identical in-flights share one run (zero extra Jev calls).
  `__cache` / `processDeduped` in `src/server.ts` are the test hooks.
  There is no persistent result cache by design (unproven benefit, retains
  dictated text, hides model changes while debugging).
- Every applied edit costs one extra confirm-keep call (`iterations=2`).
  That second call is the price of the required multi-repair behavior
  (single-edit decisions per request, re-run after each edit) — not a flag
  to optimize away.

## What NOT to build (v1 scope)

No database, UI, verifier-model pass, elaborate logging, document-state manager, or Handy fork. Only add stages if observed failures justify them. The two-call classifier routing stays a comparison prototype (`resolveTwoCall`): it ties the baseline on accuracy while costing an extra round trip, so do not promote it to production without new live evidence. Optional later: LaunchAgent plist in `macos/` for auto-start.

## Review checklist for changes

1. Does any path generate wording with non-Jev code/LLM? Reject.
2. Does any edit bypass `validateDecision`? Reject. Span path additionally needs its confidence gates; candidate path needs pre-validated options with `K` always offered and keep-fallback on malformed/unknown picks.
3. Could a negative fixture (`actually`/`sorry`/`no`/`new paragraph` as content, `very, very`) change? Add/keep a fixture proving it doesn't.
4. Are offsets (not joins) used? Is the fallback "return original" intact?
5. `npm run typecheck && npm test` green? Metrics: `falseChanges === 0`?
