import { describe, expect, it } from "vitest";
import {
  applyRoles,
  interpretRoles,
  type Role,
  type RoleAnswer,
} from "../src/roles.js";
import { tokenize } from "../src/tokenizer.js";

function ans(roles: Role[], conf = 0.9): RoleAnswer[] {
  return roles.map((role) => ({ role, confidence: conf }));
}

function run(raw: string, roles: Role[]): string | null {
  const tokens = tokenize(raw);
  const edit = interpretRoles(tokens, ans(roles));
  if (!edit || edit.kind === "keep") return raw;
  return applyRoles(raw, tokens, edit);
}

describe("roles: corrections", () => {
  it("Thursday/sorry/Friday -> Friday at three", () => {
    expect(
      run("The meeting is Thursday, sorry, Friday at three.", ["K", "K", "K", "D", "D", "M", "K", "K"]),
    ).toBe("The meeting is Friday at three.");
  });

  it("four/No/three with kept middle -> three tickets", () => {
    expect(run("Book four tickets. No, three.", ["K", "D", "K", "D", "M"])).toBe(
      "Book three tickets.",
    );
  });

  it("fifteen/no/fifty -> fifty copies", () => {
    expect(run("I need fifteen, no, fifty copies.", ["K", "K", "D", "D", "M", "K"])).toBe(
      "I need fifty copies.",
    );
  });

  it("single-copy repetition deletion", () => {
    expect(run("I I think that works.", ["D", "K", "K", "K", "K"])).toBe("I think that works.");
    expect(run("I I think that works.", ["K", "D", "K", "K", "K"])).toBe("I think that works.");
  });

  it("paragraph command span becomes a break", () => {
    expect(
      run("Project update new paragraph migration is complete.", ["K", "K", "P", "P", "K", "K", "K"]),
    ).toBe("Project update\n\nmigration is complete.");
  });

  it("all K keeps negatives", () => {
    const raw = "It was actually a very useful meeting.";
    expect(run(raw, ["K", "K", "K", "K", "K", "K", "K"])).toBe(raw);
  });

  it("trailing deletion after the repair is removed too", () => {
    expect(
      run("The meeting is Thursday, sorry, Friday, uh, at three.", ["K", "K", "K", "D", "D", "M", "D", "K", "K"]),
    ).toBe("The meeting is Friday, at three.");
  });
});

describe("roles: rejection shapes preserve the transcript", () => {
  function rejected(raw: string, roles: Role[]): boolean {
    const tokens = tokenize(raw);
    return interpretRoles(tokens, ans(roles)) === null;
  }

  it("two disconnected M spans", () => {
    expect(rejected("a b c d e f.", ["D", "M", "K", "M", "K", "K"])).toBe(true);
  });

  it("M without D", () => {
    expect(rejected("a b c.", ["K", "M", "K"])).toBe(true);
  });

  it("format mixed with M", () => {
    expect(rejected("a b c d.", ["K", "P", "P", "M"])).toBe(true);
  });

  it("mixed format kinds in one pass", () => {
    expect(rejected("a new paragraph new line b.", ["K", "P", "P", "L", "L", "K"])).toBe(true);
  });

  it("inverted repair (M before first D)", () => {
    expect(rejected("a b c d.", ["K", "M", "K", "D"])).toBe(true);
  });

  it("deleting every copy of a repeated word", () => {
    expect(rejected("I I think that works.", ["D", "D", "K", "K", "K"])).toBe(true);
  });

  it("wrong answer count", () => {
    const tokens = tokenize("a b c.");
    expect(interpretRoles(tokens, ans(["K", "K"]))).toBeNull();
  });
});
