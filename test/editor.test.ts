import { describe, expect, it } from "vitest";
import {
  applyDecision,
  applyDelete,
  applyFormatBreak,
  applyReplaceFromSource,
  joinAtEditBoundary,
  validateDecision,
} from "../src/editor.js";
import { tokenize, toAnnotatedTranscript } from "../src/tokenizer.js";
import type { JevDecision, SelectedValue } from "../src/types.js";

function idOf(text: string, surface: string, occurrence = 0): string {
  const tokens = tokenize(text);
  const hits = tokens.filter(
    (t) => t.text.toLowerCase() === surface.toLowerCase(),
  );
  if (hits.length <= occurrence) {
    throw new Error(`token "${surface}" #${occurrence} not found in: ${text}`);
  }
  return hits[occurrence].id;
}

function sel(value: string, confidence = 0.95): SelectedValue {
  return { value, confidence };
}

function decision(over: Partial<JevDecision>): JevDecision {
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

describe("tokenizer", () => {
  it("tokenizes the canonical example without changing text", () => {
    const raw = "The meeting is Thursday, sorry, Friday at three.";
    const tokens = tokenize(raw);
    expect(tokens.map((t) => t.text)).toEqual([
      "The",
      "meeting",
      "is",
      "Thursday",
      "sorry",
      "Friday",
      "at",
      "three",
    ]);
    expect(tokens.map((t) => t.id)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
    ]);
    // offsets slice back to the surface form
    for (const t of tokens) {
      expect(raw.slice(t.start, t.end)).toBe(t.text);
    }
    expect(toAnnotatedTranscript(raw, tokens)).toBe(
      "[0]The [1]meeting [2]is [3]Thursday, [4]sorry, [5]Friday [6]at [7]three.",
    );
  });

  it("annotates without touching punctuation", () => {
    const raw = "Well... Thursday, sorry, Friday.";
    const tokens = tokenize(raw);
    const annotated = toAnnotatedTranscript(raw, tokens);
    // stripping the markers must reproduce the original exactly
    expect(annotated.replace(/\[\d+\]/g, "")).toBe(raw);
    expect(annotated).toContain("Well...");
  });

  it("tokenizes Unicode words", () => {
    const raw = "Wir fahren nach München, sorry, Berlin.";
    const tokens = tokenize(raw);
    expect(tokens.map((t) => t.text)).toContain("München");
    expect(tokens.map((t) => t.text)).toContain("Berlin");
    for (const t of tokens) {
      expect(raw.slice(t.start, t.end)).toBe(t.text);
    }
  });

  it("handles empty input", () => {
    expect(tokenize("")).toEqual([]);
    expect(toAnnotatedTranscript("", [])).toBe("");
  });
});

describe("editor: corrections", () => {
  it("Thursday, sorry, Friday -> Friday", () => {
    const raw = "The meeting is Thursday, sorry, Friday.";
    const out = applyReplaceFromSource(
      raw,
      tokenize(raw),
      idOf(raw, "Thursday"),
      idOf(raw, "Thursday"),
      idOf(raw, "Friday"),
      idOf(raw, "Friday"),
      idOf(raw, "sorry"),
    );
    expect(out).toBe("The meeting is Friday.");
  });

  it("Thursday, sorry, Friday at three -> Friday at three", () => {
    const raw = "The meeting is Thursday, sorry, Friday at three.";
    const out = applyReplaceFromSource(
      raw,
      tokenize(raw),
      idOf(raw, "Thursday"),
      idOf(raw, "Thursday"),
      idOf(raw, "Friday"),
      idOf(raw, "Friday"),
      idOf(raw, "sorry"),
    );
    expect(out).toBe("The meeting is Friday at three.");
  });

  it("fifteen, no, fifty -> fifty", () => {
    const raw = "I need fifteen, no, fifty copies.";
    const out = applyReplaceFromSource(
      raw,
      tokenize(raw),
      idOf(raw, "fifteen"),
      idOf(raw, "fifteen"),
      idOf(raw, "fifty"),
      idOf(raw, "fifty"),
      idOf(raw, "no"),
    );
    expect(out).toBe("I need fifty copies.");
  });

  it("Book four tickets. No, three. -> Book three tickets.", () => {
    const raw = "Book four tickets. No, three.";
    const out = applyReplaceFromSource(
      raw,
      tokenize(raw),
      idOf(raw, "four"),
      idOf(raw, "four"),
      idOf(raw, "three"),
      idOf(raw, "three"),
      idOf(raw, "No"),
    );
    expect(out).toBe("Book three tickets.");
  });

  it("drops the comma orphaned before the full stop", () => {
    const raw = "Book four tickets, no three.";
    const out = applyReplaceFromSource(
      raw,
      tokenize(raw),
      idOf(raw, "four"),
      idOf(raw, "four"),
      idOf(raw, "three"),
      idOf(raw, "three"),
      idOf(raw, "no"),
    );
    expect(out).toBe("Book three tickets.");
  });

  it("drops punctuation that belonged to the deleted span", () => {
    const raw = "Hello, um, world.";
    const out = applyDelete(raw, tokenize(raw), idOf(raw, "um"), idOf(raw, "um"));
    expect(out).toBe("Hello, world.");
  });

  it("preserves ellipsis: Well... Thursday, sorry, Friday. -> Well... Friday.", () => {
    const raw = "Well... Thursday, sorry, Friday.";
    const out = applyReplaceFromSource(
      raw,
      tokenize(raw),
      idOf(raw, "Thursday"),
      idOf(raw, "Thursday"),
      idOf(raw, "Friday"),
      idOf(raw, "Friday"),
      idOf(raw, "sorry"),
    );
    expect(out).toBe("Well... Friday.");
  });

  it("repairs Unicode: München, sorry, Berlin", () => {
    const raw = "Wir fahren nach München, sorry, Berlin.";
    const out = applyReplaceFromSource(
      raw,
      tokenize(raw),
      idOf(raw, "München"),
      idOf(raw, "München"),
      idOf(raw, "Berlin"),
      idOf(raw, "Berlin"),
      idOf(raw, "sorry"),
    );
    expect(out).toBe("Wir fahren nach Berlin.");
  });

  it("repairs accented words: Donnerstag, sorry Freitag", () => {
    const raw = "José kommt Donnerstag, sorry Freitag.";
    const out = applyReplaceFromSource(
      raw,
      tokenize(raw),
      idOf(raw, "Donnerstag"),
      idOf(raw, "Donnerstag"),
      idOf(raw, "Freitag"),
      idOf(raw, "Freitag"),
      idOf(raw, "sorry"),
    );
    expect(out).toBe("José kommt Freitag.");
  });

  it("deletes repetition: I I think -> I think", () => {
    const raw = "I I think that works.";
    const firstI = idOf(raw, "I", 0);
    const out = applyDelete(raw, tokenize(raw), firstI, firstI);
    expect(out).toBe("I think that works.");
  });

  it("replaces formatting command with paragraph break", () => {
    const raw = "Project update new paragraph migration is complete.";
    const out = applyFormatBreak(
      raw,
      tokenize(raw),
      idOf(raw, "new"),
      idOf(raw, "paragraph"),
      "paragraph",
    );
    expect(out).toBe("Project update\n\nmigration is complete.");
  });

  it("replaces formatting command with line and bullet breaks", () => {
    const raw = "First part new line second part.";
    const line = applyFormatBreak(
      raw,
      tokenize(raw),
      idOf(raw, "new"),
      idOf(raw, "line"),
      "line",
    );
    expect(line).toBe("First part\nsecond part.");

    const raw2 = "Shopping list new bullet milk.";
    const bullet = applyFormatBreak(
      raw2,
      tokenize(raw2),
      idOf(raw2, "new"),
      idOf(raw2, "bullet"),
      "bullet",
    );
    expect(bullet).toBe("Shopping list\n- milk.");
  });

  it("absorbs the full stop that ends the formatting command", () => {
    const raw = "Hello, how's it going? New paragraph. Hi, I am me.";
    const out = applyFormatBreak(
      raw,
      tokenize(raw),
      idOf(raw, "New"),
      idOf(raw, "paragraph"),
      "paragraph",
    );
    expect(out).toBe("Hello, how's it going?\n\nHi, I am me.");

    const raw2 = "Heading new line second part";
    expect(
      applyFormatBreak(raw2, tokenize(raw2), idOf(raw2, "new"), idOf(raw2, "line"), "line"),
    ).toBe("Heading\nsecond part");
  });

  it("keeps an ellipsis that follows the command", () => {
    const raw = "First part new paragraph... and then.";
    const out = applyFormatBreak(
      raw,
      tokenize(raw),
      idOf(raw, "new"),
      idOf(raw, "paragraph"),
      "paragraph",
    );
    expect(out).toBe("First part\n\n... and then.");
  });
});

describe("editor: seam-only cleanup", () => {
  it("leaves unrelated ellipsis untouched", () => {
    expect(joinAtEditBoundary("Well... maybe", "", ".")).toBe("Well... maybe.");
    expect(joinAtEditBoundary("Well... ", "Friday", ".")).toBe("Well... Friday.");
  });

  it("collapses only seam double spaces", () => {
    expect(joinAtEditBoundary("a ", "", " b")).toBe("a b");
  });

  it("removes whitespace before punctuation at the seam", () => {
    expect(joinAtEditBoundary("Book three tickets. ", "", ".")).toBe(
      "Book three tickets.",
    );
  });

  it("does not touch interior double punctuation", () => {
    // no seam near the ellipsis: interior survives even with dots
    expect(joinAtEditBoundary("Well... Friday", "", ".")).toBe("Well... Friday.");
  });
});

describe("editor: validation (invalid => null, preserve original)", () => {
  it("rejects unknown token ids", () => {
    const raw = "Hello world.";
    const d = decision({
      op: sel("delete", 0.99),
      a: sel("99", 0.99),
      b: sel("99", 0.99),
    });
    expect(validateDecision(tokenize(raw), d).ok).toBe(false);
    expect(applyDecision(raw, tokenize(raw), d)).toBeNull();
  });

  it("rejects reversed ranges", () => {
    const raw = "a b c d.";
    const tokens = tokenize(raw);
    const d = decision({
      op: sel("delete", 0.99),
      a: sel(tokens[2].id, 0.99),
      b: sel(tokens[1].id, 0.99),
    });
    expect(validateDecision(tokens, d).ok).toBe(false);
  });

  it("rejects source before target", () => {
    const raw = "Friday is after Thursday.";
    // Friday (index 0) as source for Thursday (index 3) target -> invalid
    const bad = decision({
      op: sel("replace", 0.99),
      a: sel(idOf(raw, "Thursday"), 0.99),
      b: sel(idOf(raw, "Thursday"), 0.99),
      c: sel(idOf(raw, "Friday"), 0.99),
      d: sel(idOf(raw, "Friday"), 0.99),
      e: sel(idOf(raw, "Friday"), 0.99),
    });
    // Friday (index 0) is before Thursday (index 3) -> invalid
    expect(validateDecision(tokenize(raw), bad).ok).toBe(false);
  });

  it("rejects none spans for edits", () => {
    const raw = "Hello world.";
    const d = decision({ op: sel("delete", 0.99) });
    expect(validateDecision(tokenize(raw), d).ok).toBe(false);
  });

  it("rejects a delete that would erase every copy of a repeated word", () => {
    const raw = "I I think that works.";
    const tokens = tokenize(raw);
    const both = decision({
      op: sel("delete", 0.99),
      a: sel(idOf(raw, "I", 0), 0.99),
      b: sel(idOf(raw, "I", 1), 0.99),
    });
    expect(validateDecision(tokens, both).ok).toBe(false);
    expect(applyDecision(raw, tokens, both)).toBeNull();
    // Deleting a single copy is still allowed.
    const one = decision({
      op: sel("delete", 0.99),
      a: sel(idOf(raw, "I", 0), 0.99),
      b: sel(idOf(raw, "I", 0), 0.99),
    });
    expect(validateDecision(tokens, one).ok).toBe(true);
  });

  it("keep is a no-op", () => {
    const raw = "She said sorry and left.";
    const tokens = tokenize(raw);
    expect(applyDecision(raw, tokens, decision({ op: sel("keep") }))).toBeNull();
  });
});
