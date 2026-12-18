// Levyrail's Base Builder Code (ADR-019a §4): one public constant, exported as is.
import { describe, expect, it } from "vitest";
import { LEVYRAIL_BUILDER_CODE } from "../src/index.js";

describe("LEVYRAIL_BUILDER_CODE", () => {
  it("is the code registered on base.dev, character for character", () => {
    expect(LEVYRAIL_BUILDER_CODE).toBe("bc_47ddarlb");
    // the 7th character after `bc_` is a lower-case L, not a capital i or a one
    expect(LEVYRAIL_BUILDER_CODE.slice(3)[6]).toBe("l");
  });
});
