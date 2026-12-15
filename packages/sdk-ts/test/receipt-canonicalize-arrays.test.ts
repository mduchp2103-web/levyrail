// The canonicalizer refuses an array that carries own properties beside its indexes, which a JSON
// text cannot hold and which would otherwise be dropped from what is signed (ADR-018 §6).
import { describe, expect, it } from "vitest";
import { canonicalize, CanonicalizeError } from "../src/index.js";

describe("canonicalize and arrays", () => {
  it("refuses an array with other own properties", () => {
    expect(() => canonicalize(Object.assign([1], { x: 2 }))).toThrow(CanonicalizeError);
    expect(() => canonicalize({ a: Object.assign([], { y: null }) })).toThrow(CanonicalizeError);
  });

  it("keeps a plain array", () => {
    expect(canonicalize([1, [2, "3"], { b: [] }])).toBe('[1,[2,"3"],{"b":[]}]');
  });
});
