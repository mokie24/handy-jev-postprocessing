/**
 * Shared test helpers: token lookup, decision builder, and the ideal-Jev
 * mock (returns the "correct" decision for known correction inputs, keep
 * for everything else). Lets processor/metrics tests verify the pipeline
 * without network.
 */
import { tokenize } from "../src/tokenizer.js";
import type { JevDecideFn, JevDecision, SelectedValue } from "../src/types.js";

export function idOf(text: string, surface: string, occurrence = 0): string {
  const tokens = tokenize(text);
  const hits = tokens.filter(
    (t) => t.text.toLowerCase() === surface.toLowerCase(),
  );
  if (!hits[occurrence]) throw new Error(`missing ${surface} in ${text}`);
  return hits[occurrence].id;
}

function sel(value: string, confidence = 0.95): SelectedValue {
  return { value, confidence };
}

export function d(over: Partial<JevDecision>): JevDecision {
  return {
    op: sel("keep"),
    a: sel("none"),
    b: sel("none"),
    c: sel("none"),
    d: sel("none"),
    e: sel("none"),
    ...over,
  };
}

function replace(
  raw: string,
  target: string,
  source: string,
  cleanup: string,
  targetOcc = 0,
  sourceOcc = 0,
  cleanupOcc = 0,
): JevDecision {
  return d({
    op: sel("replace"),
    a: sel(idOf(raw, target, targetOcc)),
    b: sel(idOf(raw, target, targetOcc)),
    c: sel(idOf(raw, source, sourceOcc)),
    d: sel(idOf(raw, source, sourceOcc)),
    e: sel(idOf(raw, cleanup, cleanupOcc)),
  });
}

export function idealMock(): JevDecideFn {
  return async (raw) => {
    if (raw === "The meeting is Thursday, sorry, Friday.") {
      return replace(raw, "Thursday", "Friday", "sorry");
    }
    if (raw === "The meeting is Thursday, sorry, Friday at three.") {
      return replace(raw, "Thursday", "Friday", "sorry");
    }
    if (raw === "I need fifteen, no, fifty copies.") {
      return replace(raw, "fifteen", "fifty", "no");
    }
    if (raw === "Book four tickets. No, three.") {
      return replace(raw, "four", "three", "No");
    }
    if (raw === "I I think that works.") {
      return d({
        op: sel("delete"),
        a: sel(idOf(raw, "I", 0)),
        b: sel(idOf(raw, "I", 0)),
      });
    }
    if (raw === "Project update new paragraph migration is complete.") {
      return d({
        op: sel("paragraph"),
        a: sel(idOf(raw, "new")),
        b: sel(idOf(raw, "paragraph")),
      });
    }
    if (raw === "Meet Peter Thursday, sorry Friday, at five, actually six.") {
      return replace(raw, "Thursday", "Friday", "sorry");
    }
    if (raw === "Meet Peter Friday, at five, actually six.") {
      return replace(raw, "five", "six", "actually");
    }
    if (raw === "Well... Thursday, sorry, Friday.") {
      return replace(raw, "Thursday", "Friday", "sorry");
    }
    if (raw === "Wir fahren nach München, sorry, Berlin.") {
      return replace(raw, "München", "Berlin", "sorry");
    }
    if (raw === "José kommt Donnerstag, sorry Freitag.") {
      return replace(raw, "Donnerstag", "Freitag", "sorry");
    }
    return d({ op: sel("keep", 0.99) });
  };
}
