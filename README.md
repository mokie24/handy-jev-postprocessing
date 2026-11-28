# Handy + Jev Post-Processing

Small local macOS service that Handy uses for dictation post-processing.

```
Handy → http://127.0.0.1:11434/v1 → OpenRouter Decisions API →
typesafe/jev-1.13 → deterministic text edit → Handy receives final text
```

Input: `The meeting is Thursday, sorry, Friday at three.`
Output: `The meeting is Friday at three.`

**Rule: Jev decides which existing text means what. Code performs the edit. If uncertain, preserve the transcript.**

## Quickstart

```bash
cp .env.example .env   # put your key in OPENROUTER_API_KEY
npm install
npm run typecheck && npm test
npm run dev            # or: npm run build && npm start
```

## Handy configuration

Handy → Custom post-processing provider:

- Base URL: `http://127.0.0.1:11434/v1`
- Model: `jev-dictation`
- Prompt: any standard cleanup template, or `${output}` only. If Handy wraps
  the dictation in `<transcript>...</transcript>`, the service processes only
  the inner text and ignores the instruction wrapper.

Do not modify Handy itself. Do not send the OpenRouter key to Handy (it lives only in this service's env).

## API

`GET /v1/models` → `{data:[{id:"jev-dictation",object:"model"}]}`

`POST /v1/chat/completions` — extracts the raw transcript from the last user
message, runs Jev + deterministic edit, returns:

```json
{ "choices": [{ "message": { "role": "assistant", "content": "FINAL TEXT" }, "finish_reason": "stop" }] }
```

`GET /health` → `{ok:true}`. Binds `127.0.0.1` only.

Implementation order note: with no `OPENROUTER_API_KEY` the server is a
passthrough echo — use that to confirm Handy can send/receive before wiring Jev.

## How it works

1. **Tokenize without changing text** (`src/tokenizer.ts`, `Intl.Segmenter` word granularity, default locale). Each word gets a numeric ID (`0…`) + exact `start/end` offsets. State sent to Jev holds the transcript once, annotated in place: `[0]The [1]meeting [2]is [3]Thursday, [4]sorry, [5]Friday …`.
2. **Enumerate candidates in code** (`src/candidates.ts`, no AI): repair cues (`sorry`/`no`/`actually`/…), adjacent repetitions (either copy), fillers, formatting phrases, markerless neighbor pairs, plus one preposition-folded target per cue (so `at Thursday, sorry, Friday` can become `Friday` instead of `at Friday`) produce ≤ 12 fully-valid edit options with human-readable descriptions (`replace "four" with "three"; remove "No,"`).
3. **One Jev Choice** (`src/resolver.ts`, `POST https://openrouter.ai/api/alpha/decisions`, `model=typesafe/jev-1.13`): `K` = keep plus `A/B/…` = candidates. Jev selects; code applies the winner's exact offsets via the same validation + deterministic edit path as the span baseline (`src/editor.ts`: `delete` removes the span, `replace` copies exact chars `c…d` over `a…b` then removes `e…d`, `paragraph`→`\n\n` etc. — all seam-cleaned, Unicode-aware, Jev generates no text).
4. **Validate + fall back** (`src/processor.ts` still hosts the span baseline for comparison): IDs exist, ordering valid, source after target, no `none` where required, plus the repeated-word delete veto. Malformed/keep/no-op → original text.
5. **Iterate** up to 3 passes for multiple corrections (e.g. `… Thursday, sorry Friday, at five, actually six.` takes two passes). Stop when Jev picks `keep`. Concurrent identical transcripts share one in-flight run; no persistent result cache.

## Failure behavior

Any of: OpenRouter failure/timeout, malformed Jev output, invalid boundaries,
low confidence, or exception → return the original transcript (ordinary Handy transcription).

## Tests & metrics

```bash
npm test        # 94 tests: candidates, editor, processor (mocked Jev), server, fixtures
npm run eval    # aggregate over test/fixtures.json (mocked Jev)
npm run eval:live  # span baseline through real typesafe/jev-1.13 (needs key; never in npm test)
npm run eval:candidates  # live baseline vs one-call vs two-call (needs key; never in npm test)
```

Fixtures cover repairs (incl. `Well...` ellipsis and `München`/`José` Unicode cases), `I I` deletion, `new paragraph` plus
all negative cases (`actually…`, `This is actually correct`, quoted `"sorry, Friday."`, `I don't want Thursday, I want Friday`, `said sorry…`, `Sorry for the delay`, `display the words new paragraph`, `No, I don't…`, `very, very`) and unsupported-style instructions (`more professional`, `rewrite`, `translate`, `summarize`, all expected to stay unchanged via `keep`) — negatives must remain unchanged. Tracked: exact accuracy, **false changes (most important, must be 0)**, missed corrections, latency.

Note: the `new paragraph` fixture preserves source case (`migration`, not `Migration`) — capitalizing would be generated wording, so code keeps the original.

## Optional: run automatically on macOS

See `macos/com.apple.handy-jev-postprocessing.plist` (LaunchAgent template). Install only once the prototype is reliable with real Handy transcripts.
