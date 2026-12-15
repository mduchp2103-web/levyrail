// The canonicalizer (RFC 8785) and the signed payload check (ADR-018 §2, ADR-020 §3.6), against the
// shared vectors of tests/contract/fixtures/signed-receipts/ that the Python SDK will also pass.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  canonicalBytes,
  canonicalize,
  CanonicalizeError,
  checkSignedReceiptPayload,
} from "../src/index.js";

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../../tests/contract/fixtures/signed-receipts/${name}`, import.meta.url),
      "utf8",
    ),
  );

const { canonicalize: canonCases } = fixture("canonicalize.json") as {
  canonicalize: { name: string; input_json: string; expected: string }[];
};
const payloads = fixture("payloads.json") as {
  valid: { name: string; payload: unknown; canonical: string }[];
  invalid: { name: string; payload: unknown; path: string }[];
};

describe("canonicalize (RFC 8785)", () => {
  it.each(canonCases)("$name", ({ input_json, expected }) => {
    expect(canonicalize(JSON.parse(input_json))).toBe(expected);
  });

  it("gives the UTF-8 bytes of the canonical text", () => {
    expect(Array.from(canonicalBytes({ b: "€", a: 1 }))).toEqual(
      Array.from(new TextEncoder().encode('{"a":1,"b":"€"}')),
    );
  });

  it("refuses what JSON cannot carry, and lone surrogates", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      undefined,
      10n,
      () => 1,
      Symbol("s"),
      { a: undefined },
      new Date(0),
      new Map(),
      cyclic,
      "\uD800",
      "a\uDC00",
      { "\uDBFF": 1 },
    ])
      expect(() => canonicalize(bad), typeof bad).toThrow(CanonicalizeError);
  });

  it("allows the same object twice when it is not a cycle", () => {
    const shared = { x: 1 };
    expect(canonicalize({ a: shared, b: [shared, shared] })).toBe(
      '{"a":{"x":1},"b":[{"x":1},{"x":1}]}',
    );
    expect(canonicalize(Object.assign(Object.create(null) as object, { k: "v" }))).toBe(
      '{"k":"v"}',
    );
    expect(canonicalize("😀")).toBe('"😀"');
  });
});

describe("checkSignedReceiptPayload (ADR-018 §2, ADR-020 §3.6)", () => {
  it.each(payloads.valid)("accepts: $name", ({ payload, canonical }) => {
    const r = checkSignedReceiptPayload(payload);
    expect(r).toEqual({ ok: true, payload });
    expect(canonicalize(payload)).toBe(canonical);
  });

  it.each(payloads.invalid)("refuses: $name", ({ payload, path }) => {
    const r = checkSignedReceiptPayload(payload);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.path).toBe(path);
  });

  it("refuses null and strings as a payload", () => {
    for (const bad of [null, "x", 1, []]) expect(checkSignedReceiptPayload(bad).ok).toBe(false);
  });
});
