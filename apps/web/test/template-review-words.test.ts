import { describe, expect, it } from "vitest";
import { totalLine } from "../src/TemplateReview.js";

describe("the 30-day lines of the template review in the page's words (C12's V4 on #1541)", () => {
  it("says each decision in words, past for then and 'would' for the new policy", () => {
    expect(totalLine({ then: "ALLOW", draft: "REQUIRE_APPROVAL", count: 4 })).toBe(
      "4 actions: allowed then, would ask a person under the new policy",
    );
    expect(totalLine({ then: "DENY", draft: "ALLOW", count: 2 })).toBe(
      "2 actions: refused then, would allow under the new policy",
    );
    expect(totalLine({ then: "REQUIRE_APPROVAL", draft: "DENY", count: 3 })).toBe(
      "3 actions: asked a person then, would refuse under the new policy",
    );
  });

  it("uses the singular for one action and never shows an API word", () => {
    const line = totalLine({ then: "REQUIRE_APPROVAL", draft: "unreadable", count: 1 });
    expect(line).toBe("1 action: asked a person then, could not be read under the new policy");
    expect(line).not.toMatch(/ALLOW|DENY|REQUIRE_APPROVAL|unreadable/);
  });
});
