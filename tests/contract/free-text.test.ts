// The free text of a public schema (#422, note 4): a string far longer than the limit is refused
// by its length, before the check that normalises it (NFC of a 10 MB string takes ~150 ms).
import { afterEach, describe, expect, it, vi } from "vitest";
import { freeText } from "../../packages/contracts/src/api/common.js";

describe("freeText", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("still accepts readable text up to its limit and refuses what is empty or too long", () => {
    const t = freeText(10);
    expect(t.safeParse("hello").success).toBe(true);
    expect(t.safeParse("é".repeat(10)).success).toBe(true);
    // a decomposed text is counted after NFC: ten letters, twenty code points before
    expect(t.safeParse("é".repeat(10)).success).toBe(true);
    // the longest composition of NFC: alpha with three combining marks (U+1F82) is four units
    // before and one after, so ten of them are ten letters in forty units (review of C6, S1)
    expect(t.safeParse("\u03b1\u0313\u0300\u0345".repeat(10)).success).toBe(true);
    expect(t.safeParse("a".repeat(11)).success).toBe(false);
    expect(t.safeParse("   ").success).toBe(false);
  });

  it("refuses an absurdly long string without normalising it", () => {
    const normalize = vi.spyOn(String.prototype, "normalize");
    const huge = "a".repeat(2_000_000);
    expect(freeText(500).safeParse(huge).success).toBe(false);
    expect(normalize).not.toHaveBeenCalled();
  });
});
