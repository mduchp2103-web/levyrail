import { describe, expect, it } from "vitest";
import { unsignedVerdict } from "../src/SignatureNote.js";

/** A `signatures` that is not an array shows no signature line, never a crash (C7 on #1416). */
describe("unsignedVerdict with a malformed signatures field", () => {
  it.each([
    ["null", null],
    ["an object", { length: 0 }],
    ["a string", ""],
  ])("%s: no line", (_name, signatures) => {
    expect(unsignedVerdict(signatures as never, "not_signed_yet")).toBeNull();
  });
});
