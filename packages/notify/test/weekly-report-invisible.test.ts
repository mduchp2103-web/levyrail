// ADR-027 §2.2, amendment of 25/12/2026 (R3-5): the org's name in the weekly e-mail also turns
// U+200B, U+2060 and U+FEFF into a space, so two words never join. U+200C and U+200D stay.
import { describe, expect, it } from "vitest";
import { cleanOrgName, confirmationAgencyName } from "../src/index.js";

describe("cleanOrgName, the invisible characters of ADR-027 §2.8", () => {
  it.each([
    ["200B", "\u200B"],
    ["2060", "\u2060"],
    ["FEFF", "\uFEFF"],
  ])("turns U+%s into a space", (_code, c) => {
    expect(cleanOrgName(`Acme${c}Client`)).toBe("Acme Client");
  });
  it("a name of only those characters has no name", () => {
    expect(cleanOrgName("\u200B\u2060\uFEFF")).toBe("(no name)");
  });
  it.each([
    ["200C", "\u200C"],
    ["200D", "\u200D"],
  ])("keeps the joiner U+%s", (_code, c) => {
    expect(cleanOrgName(`a${c}b`)).toBe(`a${c}b`);
  });
});

describe("the agency's name for its client, with the same characters", () => {
  const WITHHELD = "An agency that uses Levyrail";
  it.each(["evil\u2060.com", "evil.\uFEFFcom", "600\u200B700\u2060800"])(
    "reads %j without them",
    (name) => {
      expect(confirmationAgencyName(name)).toBe(WITHHELD);
    },
  );
  it.each(["\u200B\u2060\uFEFF", "\u3164\u200B", "\u200C", " \u200B "])(
    "withholds %j, which shows nothing",
    (name) => {
      expect(confirmationAgencyName(name)).toBe(WITHHELD);
    },
  );
  it("prints an ordinary name with a space in their place", () => {
    expect(confirmationAgencyName("Studio\u200BNord")).toBe("Studio Nord");
  });
});
