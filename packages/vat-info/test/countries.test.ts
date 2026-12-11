import { describe, expect, it } from "vitest";
import { MEMBER_STATES, memberByIso, memberByVies } from "../src/index.js";

describe("the 27 Member States", () => {
  it("are 27, each ISO code and VIES prefix unique", () => {
    expect(MEMBER_STATES).toHaveLength(27);
    expect(new Set(MEMBER_STATES.map((m) => m.iso)).size).toBe(27);
    expect(new Set(MEMBER_STATES.map((m) => m.vies)).size).toBe(27);
  });

  it("differ between ISO and VIES only for Greece (GR / EL), and map both ways", () => {
    const differing = MEMBER_STATES.filter((m) => m.iso !== m.vies);
    expect(differing).toEqual([{ iso: "GR", vies: "EL" }]);
    expect(memberByIso("GR")?.vies).toBe("EL");
    expect(memberByVies("EL")?.iso).toBe("GR");
  });

  it("refuse EL as an ISO code, GR as a VIES prefix, and countries outside the 27", () => {
    expect(memberByIso("EL")).toBeUndefined();
    expect(memberByVies("GR")).toBeUndefined();
    for (const outside of ["GB", "US", "VN", "CH", "NO", "XI"]) {
      expect(memberByIso(outside)).toBeUndefined();
      expect(memberByVies(outside)).toBeUndefined();
    }
  });
});
