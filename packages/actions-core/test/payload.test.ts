// ADR-006 §2.8 and §5 item 5; docs/lev-013/spec.md §2.
import { jcs } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import {
  MAX_PAYLOAD_BYTES,
  PAYLOAD_ERROR_CODES,
  PayloadError,
  canonicalPayload,
  canonicalValue,
} from "../src/index.js";

const refused = (payload: unknown): { code: string; path: string } => {
  try {
    canonicalPayload(payload);
  } catch (e) {
    if (e instanceof PayloadError) return { code: e.code, path: e.path };
    throw e;
  }
  throw new Error("expected a PayloadError, but the payload was accepted");
};

const NFC = "café";
const NFD = "café";
/** Exactly `depth` nested containers, objects and arrays alternating, an object on top. */
const nested = (depth: number): unknown => {
  let v: unknown = { leaf: true };
  for (let i = 1; i < depth; i++) v = (depth - 1 - i) % 2 === 0 ? { k: v } : [v];
  return v;
};

describe("canonicalPayload", () => {
  it("keeps the structure and puts every string and key in NFC", () => {
    const out = canonicalPayload({ [NFD]: [NFD, 1, true, null, { b: "x", a: -5 }] });
    expect(out).toEqual({ [NFC]: [NFC, 1, true, null, { b: "x", a: -5 }] });
    expect(Object.keys(out)).toEqual([NFC]);
  });

  it("is idempotent and does not change its input", () => {
    const input = { z: [NFD], a: { [NFD]: 1 } };
    const copy = structuredClone(input);
    const once = canonicalPayload(input);
    expect(input).toEqual(copy);
    expect(Object.keys(input.a)).toEqual([NFD]);
    expect(jcs(canonicalPayload(once))).toBe(jcs(once));
  });

  it("accepts integers up to ±(2^53 − 1), and -0 as 0; refuses every other number", () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(canonicalPayload({ a: max, b: -max, c: -0 })).toEqual({ a: max, b: -max, c: 0 });
    expect(Object.is(canonicalPayload({ c: -0 }).c, 0)).toBe(true);
    for (const n of [1.5, 0.1, max + 1, -max - 1, 1e21])
      expect(refused({ price: n })).toEqual({ code: "number_not_integer", path: "$.price" });
    for (const n of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
      expect(refused({ price: n })).toEqual({ code: "not_json", path: "$.price" });
  });

  it("refuses two keys that are equal after NFC, wherever they are", () => {
    expect(refused({ [NFC]: 1, [NFD]: 2 }).code).toBe("duplicate_key");
    expect(refused({ items: [{ ok: 1 }, { [NFD]: 1, [NFC]: 2 }] })).toMatchObject({
      code: "duplicate_key",
    });
    expect(refused({ items: [{ ok: 1 }, { [NFD]: 1, [NFC]: 2 }] }).path).toContain("$.items[1]");
  });

  it("accepts depth 16 and refuses depth 17", () => {
    expect(() => canonicalPayload(nested(16))).not.toThrow();
    expect(refused(nested(17)).code).toBe("too_deep");
    // An array of scalars at the last level is still one level.
    expect(() => canonicalPayload({ a: nested(15) })).not.toThrow();
    expect(refused({ a: nested(16) }).code).toBe("too_deep");
  });

  it("accepts a canonical size of exactly 64 KiB and refuses one byte more", () => {
    const overhead = Buffer.byteLength(jcs({ s: "" }), "utf8");
    const fits = { s: "a".repeat(MAX_PAYLOAD_BYTES - overhead) };
    expect(Buffer.byteLength(jcs(fits), "utf8")).toBe(MAX_PAYLOAD_BYTES);
    expect(() => canonicalPayload(fits)).not.toThrow();
    expect(refused({ s: `${fits.s}a` })).toEqual({ code: "too_large", path: "$" });
    // Size is counted in bytes of the canonical form, not in characters.
    expect(refused({ s: "é".repeat(MAX_PAYLOAD_BYTES / 2) }).code).toBe("too_large");
  });

  it("refuses strings and keys with a lone surrogate", () => {
    expect(refused({ a: "x\ud800" })).toEqual({ code: "string_invalid", path: "$.a" });
    expect(refused({ "\udc00k": 1 }).code).toBe("string_invalid");
    expect(canonicalPayload({ a: "😀" })).toEqual({ a: "😀" });
  });

  it("refuses everything that is not plain JSON, and never repairs it", () => {
    const cases: [unknown, string][] = [
      [{ a: undefined }, "$.a"],
      [{ a: [1, undefined] }, "$.a[1]"],
      // eslint-disable-next-line no-sparse-arrays
      [{ a: [1, , 3] }, "$.a[1]"],
      [{ a: new Date(0) }, "$.a"],
      [{ a: new Map() }, "$.a"],
      [{ a: 10n }, "$.a"],
      [{ a: () => 1 }, "$.a"],
      [{ a: Symbol("s") }, "$.a"],
      [{ a: { [Symbol("s")]: 1 } }, "$.a"],
      [
        {
          a: new (class Box {
            x = 1;
          })(),
        },
        "$.a",
      ],
    ];
    for (const [payload, path] of cases)
      expect(refused(payload)).toEqual({ code: "not_json", path });
    for (const top of [null, [], "x", 1, undefined])
      expect(refused(top)).toEqual({ code: "not_json", path: "$" });
  });

  it("keeps an own __proto__ key as data and never pollutes a prototype", () => {
    const parsed: unknown = JSON.parse('{"__proto__": {"admin": true}, "constructor": "x"}');
    const out = canonicalPayload(parsed);
    expect(Object.keys(out).sort()).toEqual(["__proto__", "constructor"]);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(({} as { admin?: boolean }).admin).toBeUndefined();
    expect((out as { admin?: boolean }).admin).toBeUndefined();
    expect(jcs(out)).toBe('{"__proto__":{"admin":true},"constructor":"x"}');
    // An object without a prototype (as some parsers build) is plain JSON too.
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    expect(canonicalPayload(bare)).toEqual({ a: 1 });
  });

  it("names the path of the first violation without quoting the value", () => {
    const e = refused({ order: { "line items": [{ price: 9.99 }] } });
    expect(e).toEqual({ code: "number_not_integer", path: '$.order["line items"][0].price' });
    try {
      canonicalPayload({ secret: 1.5 });
    } catch (err) {
      expect((err as Error).message).not.toContain("1.5");
    }
  });

  it("the code list is closed", () => {
    expect([...PAYLOAD_ERROR_CODES].sort()).toEqual([
      "duplicate_key",
      "not_json",
      "number_not_integer",
      "string_invalid",
      "too_deep",
      "too_large",
    ]);
  });

  it("canonicalValue accepts any JSON value at the top", () => {
    expect(canonicalValue(NFD)).toBe(NFC);
    expect(canonicalValue([1, NFD])).toEqual([1, NFC]);
    expect(canonicalValue(null)).toBeNull();
  });
});
