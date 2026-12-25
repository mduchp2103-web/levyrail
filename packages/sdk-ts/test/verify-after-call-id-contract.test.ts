// Finding T11: the call id a wrapper keeps is sent as `external.action_id`, so it keeps exactly the
// ids the contract's `AsciiId` accepts, and gives any other a fresh UUID.
import { describe, expect, it } from "vitest";
import { AsciiId } from "../../contracts/src/api/common.js";
import { newRunId } from "../src/verify-after/run.js";
import { callIdFor } from "../src/verify-after/text.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("callIdFor keeps only what external.action_id accepts (T11)", () => {
  it("agrees with AsciiId on every printable character at the start, middle and end", () => {
    for (let n = 0x20; n <= 0x7e; n++) {
      const c = String.fromCharCode(n);
      for (const id of [`${c}a`, `a${c}b`, `a${c}`, c]) {
        const kept = callIdFor(id) === id;
        expect([id, kept]).toEqual([id, AsciiId.safeParse(id).success]);
      }
    }
  });

  it("gives an id with a space a fresh UUID, which the contract accepts", () => {
    for (const id of [" a", "a ", "a b", " "]) {
      const out = callIdFor(id);
      expect(out).toMatch(UUID);
      expect(AsciiId.safeParse(out).success).toBe(true);
    }
  });

  it("still keeps 1 and 255 characters", () => {
    for (const id of ["x", "x".repeat(255)]) expect(callIdFor(id)).toBe(id);
  });

  it("keeps the edges of the range, ! and ~", () => {
    for (const id of ["!", "~", "!~"]) expect(callIdFor(id)).toBe(id);
  });
});

describe("a run id is only hashed, so it keeps the old range (T11)", () => {
  it("keeps a run or thread id with a space, and replaces one that is not printable ASCII", () => {
    expect(newRunId("thread 7")).toBe("thread 7");
    expect(newRunId("x".repeat(255))).toBe("x".repeat(255));
    for (const bad of ["", "x".repeat(256), "a\nb", "caf\u00e9", 7])
      expect(newRunId(bad)).toMatch(UUID);
  });
});
