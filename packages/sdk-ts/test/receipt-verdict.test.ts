// verifyReceiptSignatures and compareReceipt (ADR-018 §6, amended by #1388) against the shared
// receipt-level vectors of tests/contract/fixtures/signed-receipts/receipts.json (TEST KEYS only,
// made by generate_receipts.py), which the Python SDK will also pass.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compareReceipt, instantMs, verifyReceipt, verifyReceiptSignatures } from "../src/index.js";

const read = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../../tests/contract/fixtures/signed-receipts/${name}`, import.meta.url),
      "utf8",
    ),
  );
interface Case {
  readonly name: string;
  readonly receipt: Record<string, unknown>;
  readonly jwks: string;
  readonly expected_issuer: string;
  readonly expected: {
    readonly result: string;
    readonly receipt_version: number | null;
    readonly signed_result?: string;
    readonly fields?: readonly string[];
    readonly earlier_revoked?: boolean;
  };
}
const { cases } = read("receipts.json") as { cases: Case[] };
const { jwks } = read("jws.json") as { jwks: Record<string, unknown> };

const verdictOf = (c: Case) =>
  verifyReceiptSignatures(c.receipt, jwks[c.jwks], { expectedIssuer: c.expected_issuer });

describe("verifyReceiptSignatures (ADR-018 §6)", () => {
  it.each(cases)("$name → $expected.result", async (c) => {
    const v = await verdictOf(c);
    const got: Record<string, unknown> = { result: v.result, receipt_version: v.receipt_version };
    if (v.signed_result !== undefined) got.signed_result = v.signed_result;
    if (v.fields !== undefined) got.fields = v.fields;
    if (v.earlier_revoked !== undefined) got.earlier_revoked = v.earlier_revoked;
    expect(got).toEqual(c.expected);
    // earlier_revoked is always there on valid and valid_key_retired, never on another result
    const decided = ["valid", "valid_key_retired"].includes(v.result);
    expect(v.earlier_revoked !== undefined, c.name).toBe(decided);
    // the payload comes back only for a verdict that rests on a signature that counts
    const signed = ["valid", "valid_key_retired", "older_version_signed"].includes(v.result);
    expect(v.payload !== undefined, c.name).toBe(signed);
    const reason = c.receipt.unsigned_reason;
    expect(v.unsigned_reason).toBe(typeof reason === "string" ? reason : null);
  });

  it("covers every result of ADR-018 §6 but key_revoked_anchored_before (ADR-023)", () => {
    const seen = new Set(cases.map((c) => c.expected.result));
    for (const r of [
      "unsigned",
      "valid",
      "valid_key_retired",
      "key_revoked",
      "unknown_kid",
      "invalid_signature",
      "malformed",
      "wrong_issuer",
      "payload_mismatch",
      "older_version_signed",
    ])
      expect(seen.has(r), r).toBe(true);
  });

  it("never throws on a receipt out of form", async () => {
    const main = jwks.main;
    for (const receipt of [
      null,
      "x",
      [],
      { signatures: "x" },
      { signatures: [null] },
      { signatures: [{ receipt_version: 0, jws: "a.b.c" }] },
      { signatures: [{ receipt_version: 1.5, jws: "a.b.c" }] },
      { signatures: [{ receipt_version: 1, kid: "lr-202612-00000000", jws: 7 }] },
      { signatures: Array.from({ length: 1001 }, () => ({})) },
    ])
      expect((await verifyReceiptSignatures(receipt, main)).result).toMatch(
        /^(malformed|unsigned)$/,
      );
  });
});

describe("compareReceipt (ADR-018 §6)", () => {
  const valid = cases.find((c) => c.name === "valid");
  if (valid === undefined) throw new Error("receipts.json is missing its valid case");
  const payloadOf = async () => {
    const [entry] = valid.receipt.signatures as { jws: string }[];
    const v = await verifyReceipt(entry?.jws ?? "", jwks.main);
    if (v.payload === undefined) throw new Error("the valid case does not verify");
    return v.payload;
  };

  it("matches the receipt it was signed for, and names a receipt of another shape", async () => {
    const p = await payloadOf();
    expect(compareReceipt(p, valid.receipt)).toEqual({ result: "match" });
    expect(compareReceipt(p, { ...valid.receipt, schema: "levyrail.receipt.v9" })).toEqual({
      result: "payload_mismatch",
      fields: ["schema"],
    });
    expect(compareReceipt(p, null)).toEqual({ result: "payload_mismatch", fields: ["schema"] });
  });

  it("names every field that differs, together", async () => {
    const p = await payloadOf();
    const r = { ...valid.receipt, type: "cms.update_post", evidence_level: "observed" };
    expect(compareReceipt(p, r)).toEqual({
      result: "payload_mismatch",
      fields: ["type", "verification.evidence_level"],
    });
  });

  it("compares a receipt_version only where the receipt shows one", async () => {
    const p = await payloadOf();
    expect(compareReceipt(p, { ...valid.receipt, receipt_version: 1 }).result).toBe("match");
    expect(compareReceipt(p, { ...valid.receipt, receipt_version: 2 })).toEqual({
      result: "payload_mismatch",
      fields: ["receipt_version"],
    });
  });

  it("counts a generic target's host as absent", async () => {
    const p = await payloadOf();
    const generic = {
      kind: "generic",
      host: "shop-a.example.com",
      url: "https://shop-a.example.com/",
    };
    expect(compareReceipt(p, { ...valid.receipt, target: generic })).toEqual({
      result: "payload_mismatch",
      fields: ["target.host"],
    });
  });

  it("refuses a check list with a duplicate or a check out of form", async () => {
    const p = await payloadOf();
    const check = { check: "post_status", result: "pass", checked_at: "2026-12-16T14:00:05.120Z" };
    for (const results of [[check, check], [{ ...check, checked_at: "yesterday" }], "x"])
      expect(
        compareReceipt(p, { ...valid.receipt, verification: { status: "VERIFIED", results } }),
      ).toEqual({ result: "payload_mismatch", fields: ["verification.checks"] });
  });
});

describe("instantMs", () => {
  it("reads RFC 3339 times as whole milliseconds, truncating", () => {
    const ms = Date.parse("2026-12-16T14:00:00.123Z");
    for (const t of [
      "2026-12-16T14:00:00.123Z",
      "2026-12-16T14:00:00.123999Z",
      "2026-12-16T15:00:00.123+01:00",
    ])
      expect(instantMs(t), t).toBe(ms);
    expect(instantMs("2026-12-16T14:00:00Z")).toBe(Date.parse("2026-12-16T14:00:00.000Z"));
    for (const t of [
      "2026-12-16 14:00:00Z",
      "2026-12-16T14:00:00",
      7,
      null,
      "2026-13-40T00:00:00Z",
      "2026-02-30T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-12-16T24:00:00Z",
      "2026-12-16T14:60:00Z",
      "2026-12-16T14:00:60Z",
      "0000-01-01T00:00:00Z",
      "2026-12-16T14:00:00+24:00",
    ])
      expect(instantMs(t), String(t)).toBeNull();
    expect(instantMs("2028-02-29T00:00:00Z")).toBe(Date.parse("2028-02-29T00:00:00.000Z"));
  });
});
