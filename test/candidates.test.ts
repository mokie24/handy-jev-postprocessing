import { describe, expect, it } from "vitest";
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
} from "../src/candidates.js";
import { applyDecision, validateDecision } from "../src/editor.js";
import { tokenize } from "../src/tokenizer.js";

function has(
  raw: string,
  want: { kind: string; a: number; b: number; c: number; d: number; e: number },
): boolean {
  const tokens = tokenize(raw);
  const all = [
    ...genCueRepairs(tokens),
    ...genCueDeletions(tokens),
    ...genRepetitions(tokens),
    ...genFillers(tokens),
    ...genFormats(tokens),
    ...genMarkerless(tokens),
  ];
  return all.some(
    (r) =>
      r.kind === want.kind && r.a === want.a && r.b === want.b && r.c === want.c && r.d === want.d && r.e === want.e,
  );
}

function applyKey(raw: string, cands: EditCandidate[], key: string): string | null {
  const tokens = tokenize(raw);
  const cand = cands.find((c) => c.key === key);
  if (!cand) return null;
  const d = candidateToDecision(cand);
  expect(validateDecision(tokens, d).ok).toBe(true);
  return applyDecision(raw, tokens, d);
}

describe("candidates: correction coverage", () => {
  it("Thursday/sorry/Friday repair is generated", () => {
    expect(has("The meeting is Thursday, sorry, Friday.", { kind: "replace", a: 3, b: 3, c: 5, d: 5, e: 4 })).toBe(true);
  });

  it("four/No/three repair is generated (target two back, kept middle)", () => {
    expect(has("Book four tickets. No, three.", { kind: "replace", a: 1, b: 1, c: 4, d: 4, e: 3 })).toBe(true);
  });

  it("I I generates both deletions with disambiguating labels", () => {
    const tokens = tokenize("I I think that works.");
    const cands = finalize("I I think that works.", tokens, genRepetitions(tokens));
    expect(cands).toHaveLength(2);
    expect(cands[0].description).toBe('delete first "I"');
    expect(cands[1].description).toBe('delete second "I"');
    expect(applyKey("I I think that works.", cands, "A")).toBe("I think that works.");
  });

  it("new paragraph generates a format candidate that applies", () => {
    const raw = "Project update new paragraph migration is complete.";
    const cands = finalize(raw, tokenize(raw), genFormats(tokenize(raw)));
    expect(cands).toHaveLength(1);
    expect(cands[0].description).toBe('replace "new paragraph" with paragraph break');
    expect(applyKey(raw, cands, "A")).toBe("Project update\n\nmigration is complete.");
  });

  it("Thursday repair candidate applies to the expected text", () => {
    const raw = "The meeting is Thursday, sorry, Friday at three.";
    const cands = finalize(raw, tokenize(raw), genCueRepairs(tokenize(raw)));
    const target = cands.find((c) => c.a === 3 && c.c === 5);
    expect(target?.description).toBe('replace "Thursday" with "Friday"; remove "sorry,"');
    expect(applyKey(raw, cands, target!.key)).toBe("The meeting is Friday at three.");
  });

  it("offers a preposition-folded target so no dangling preposition survives", () => {
    const raw = "The meeting is at Thursday, sorry, Friday at three.";
    const cands = finalize(raw, tokenize(raw), genCueRepairs(tokenize(raw)));
    const wide = cands.find((c) => c.a === 3 && c.b === 4);
    expect(wide?.description).toBe('replace "at Thursday" with "Friday"; remove "sorry,"');
    expect(applyKey(raw, cands, wide!.key)).toBe("The meeting is Friday at three.");
  });

  it("does not fold a preposition when the target has none", () => {
    const raw = "The meeting is Thursday, sorry, Friday at three.";
    const cands = finalize(raw, tokenize(raw), genCueRepairs(tokenize(raw)));
    expect(cands.some((c) => c.b > c.a && c.kind === "replace")).toBe(false);
  });
});

describe("candidates: limits and shape", () => {
  it("truncates to MAX_CANDIDATES with keys A..", () => {
    const raw = "Sorry no actually rather instead sorry no actually word word.";
    const tokens = tokenize(raw);
    const cands = finalize(raw, tokens, [
      ...genCueRepairs(tokens),
      ...genCueDeletions(tokens),
      ...genRepetitions(tokens),
      ...genMarkerless(tokens),
    ]);
    expect(cands.length).toBeLessThanOrEqual(MAX_CANDIDATES);
    expect(cands.map((c) => c.key)).toEqual(cands.map((_, i) => String.fromCharCode(65 + i)));
  });

  it("descriptions quote transcript words, never opaque tuples", () => {
    const raw = "Book four tickets. No, three.";
    const tokens = tokenize(raw);
    const cands = finalize(raw, tokens, [...genCueRepairs(tokens), ...genCueDeletions(tokens)]);
    expect(cands.length).toBeGreaterThan(0);
    for (const c of cands) {
      expect(c.description).toContain('"');
      expect(c.description).not.toMatch(/[A-Z]:\d+:\d+/);
    }
  });

  it("negatives still generate (Jev must pick keep) without throwing", () => {
    for (const raw of [
      "It was actually a very useful meeting.",
      "She said sorry and left.",
      "Make that more professional.",
    ]) {
      const tokens = tokenize(raw);
      const cands = finalize(raw, tokens, [...genCueRepairs(tokens), ...genCueDeletions(tokens)]);
      expect(Array.isArray(cands)).toBe(true);
    }
  });

  it("markerless fallback covers cue-less pairs", () => {
    expect(has("The meeting is Thursday Friday.", { kind: "replace", a: 3, b: 3, c: 4, d: 4, e: 4 })).toBe(true);
  });
});
