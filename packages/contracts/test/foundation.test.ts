import { readFileSync } from "node:fs";
import fc from "fast-check";
import { Webhook } from "standardwebhooks";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { rational } from "@levyrail/money";
import {
  AtomicAmount,
  CanonicalExactDecimal,
  ExactDecimal,
  PROBLEMS,
  PROBLEM_CODES,
  Problem,
  UUID_V7_RE,
  compareIdempotent,
  createUuidV7,
  decodeExact,
  encodeExact,
  isCanonicalExact,
  isLevyrailEventType,
  jcs,
  jcsSha256,
  levyrailEvent,
  parseIdempotencyKey,
  problem,
  requestFingerprint,
  signWebhook,
  toDisplay,
  uuidV7Time,
  verifyWebhook,
} from "../src/index.js";

describe("UUIDv7 (RFC 9562)", () => {
  it("reproduces the RFC 9562 Appendix B.2 test vector with a fixed clock and randomness", () => {
    // unix_ts_ms 0x017F22E279B0, rand_a 0xCC3, rand_b 0b01 + 0x8C4DC0C0C07398F.
    const rand74 = (0xcc3n << 62n) | 0x18c4dc0c0c07398fn;
    const bytes = Uint8Array.from({ length: 10 }, (_, i) =>
      Number((rand74 >> BigInt(8 * (9 - i))) & 0xffn),
    );
    const gen = createUuidV7({ now: () => 0x017f22e279b0, random: () => bytes });
    expect(gen()).toBe("017F22E2-79B0-7CC3-98C4-DC0C0C07398F".toLowerCase());
  });

  it("sets version 7 and the RFC variant; encodes the time", () => {
    const id = createUuidV7({ now: () => 1_700_000_000_123 })();
    expect(id).toMatch(UUID_V7_RE);
    expect(uuidV7Time(id)).toBe(1_700_000_000_123);
  });

  it("is strictly increasing in the same millisecond and when the clock steps back", () => {
    let t = 1_000;
    const gen = createUuidV7({ now: () => t });
    const ids: string[] = [];
    for (let i = 0; i < 2000; i++) {
      if (i === 1000) t = 500; // clock goes backwards
      ids.push(gen());
    }
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("moves the timestamp on when the random part overflows", () => {
    const max = new Uint8Array(10).fill(0xff);
    const gen = createUuidV7({ now: () => 42, random: () => max });
    const a = gen();
    const b = gen();
    expect(b > a).toBe(true);
    expect(uuidV7Time(b)).toBe(43);
  });
});

describe("JCS (RFC 8785)", () => {
  const fx = (name: string, kind: "input" | "output") =>
    readFileSync(new URL(`fixtures/rfc8785/${name}.${kind}.txt`, import.meta.url), "utf8");
  it.each(["values", "weird", "structures", "arrays", "unicode", "french"])(
    "matches the reference output for %s",
    (name) => {
      expect(jcs(JSON.parse(fx(name, "input")))).toBe(fx(name, "output").replace(/\n$/, ""));
    },
  );

  it("hashes the canonical form", () => {
    expect(jcsSha256({ b: 1, a: [true, null] })).toBe(jcsSha256({ a: [true, null], b: 1 }));
    expect(jcsSha256({})).toBe("44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
  });

  it.each([
    ["bigint", { a: 1n }],
    ["undefined", { a: undefined }],
    ["NaN", [Number.NaN]],
    ["Infinity", [Number.POSITIVE_INFINITY]],
    ["a function", { f: () => 1 }],
    ["a Date", { d: new Date(0) }],
    ["a lone surrogate", "\ud800"],
  ])("refuses %s", (_n, v) => {
    expect(() => jcs(v)).toThrow(TypeError);
  });
});

describe("exact numbers on the wire", () => {
  it.each([
    ["0.0046", "0.0046"],
    ["1.50", "1.5"],
    ["+3", "3"],
    ["-0.000", "0"],
    ["6/4", "1.5"],
    ["46/123", "46/123"],
    ["-92/246", "-46/123"],
    ["1/3", "1/3"],
    ["7/8", "0.875"],
  ])("%s decodes and re-encodes as %s", (input, canonical) => {
    expect(encodeExact(decodeExact(input))).toBe(canonical);
    expect(isCanonicalExact(canonical)).toBe(true);
  });

  it("round-trips any rational through its canonical form", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        (n, d) => {
          const r = rational(n, d);
          const s = encodeExact(r);
          expect(isCanonicalExact(s)).toBe(true);
          expect(decodeExact(s)).toEqual(r);
        },
      ),
    );
  });

  it("refuses a zero denominator, JSON numbers and non-canonical forms where canonical is required", () => {
    expect(() => decodeExact("1/0")).toThrow(RangeError);
    expect(ExactDecimal.safeParse(0.5).success).toBe(false);
    expect(ExactDecimal.safeParse("1e3").success).toBe(false);
    expect(CanonicalExactDecimal.safeParse("1.50").success).toBe(false);
    expect(CanonicalExactDecimal.safeParse("2/4").success).toBe(false);
    expect(CanonicalExactDecimal.safeParse("0.5").success).toBe(true);
  });

  it("AtomicAmount: integer string, CAIP-19 asset, decimals", () => {
    const usdc = {
      value: "24600",
      asset: "eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      decimals: 6,
    };
    expect(AtomicAmount.parse(usdc)).toEqual(usdc);
    expect(AtomicAmount.safeParse({ ...usdc, value: 24600 }).success).toBe(false);
    expect(AtomicAmount.safeParse({ ...usdc, value: "-1" }).success).toBe(false);
    expect(AtomicAmount.safeParse({ ...usdc, value: "01" }).success).toBe(false);
    expect(AtomicAmount.safeParse({ ...usdc, asset: "USDC" }).success).toBe(false);
    expect(
      AtomicAmount.safeParse({ value: "100", asset: "swift:0/iso4217:EUR", decimals: 2 }).success,
    ).toBe(true);
  });

  it("toDisplay is exact", () => {
    expect(toDisplay({ value: "24600", decimals: 6 })).toBe("0.0246");
    expect(toDisplay({ value: "1", decimals: 18 })).toBe("0.000000000000000001");
    expect(toDisplay({ value: "1000000000000000000001", decimals: 18 })).toBe(
      "1000.000000000000000001",
    );
    expect(toDisplay({ value: "0", decimals: 6 })).toBe("0");
  });
});

describe("CloudEvents envelope", () => {
  const schema = levyrailEvent(z.object({ evidence_refs: z.array(z.string()) }));
  const good = {
    specversion: "1.0",
    id: createUuidV7()(),
    type: "com.levyrail.payment.settled",
    source: "https://levyrail.com/x402",
    time: "2027-03-04T10:15:00Z",
    datacontenttype: "application/json",
    tenantid: "org_1",
    recordedat: "2027-03-04T10:15:01Z",
    data: { evidence_refs: ["ev_1", "ev_2"] },
  };
  it("accepts a valid event with evidence references in data", () => {
    expect(schema.safeParse(good).success).toBe(true);
    expect(
      schema.safeParse({ ...good, correlationid: "c1", traceflag: true, retries: 3 }).success,
    ).toBe(true);
  });
  it.each([
    ["an array extension attribute", { evidencerefs: ["ev_1"] }],
    ["an object extension attribute", { meta: { a: 1 } }],
    ["an upper-case attribute name", { tenantId: "x" }],
    ["a name over 20 characters", { abcdefghijklmnopqrstu: "x" }],
    ["an unknown type", { type: "com.levyrail.payment.teleported.x" }],
    ["a type outside the groups", { type: "com.levyrail.quote.printed" }],
    ["a non-UUIDv7 id", { id: "8e03978e-40d5-43e8-bc93-6894a57f9324" }],
  ])("refuses %s", (_n, change) => {
    expect(schema.safeParse({ ...good, ...change }).success).toBe(false);
  });
  it("knows the V2.1 and quote event types", () => {
    for (const t of [
      "payment.settled",
      "quote.bound",
      "invoice.issued",
      "credit_note.issued",
      "mandate.revoked",
      "obligation.exceeded",
      "wallet.proof_submitted",
    ]) {
      expect(isLevyrailEventType(`com.levyrail.${t}`)).toBe(true);
    }
    expect(isLevyrailEventType("com.levyrail.quote.paid")).toBe(false);
  });
});

describe("Problem details (RFC 9457)", () => {
  it("every code builds a valid problem with its status", () => {
    for (const code of PROBLEM_CODES) {
      const p = problem(code, {
        detail: "x",
        ...(code === "not_undoable" ? { reason: "is_undo" } : {}),
        ...(code === "receipt_version_changed" ? { current_receipt_version: 2 } : {}),
      });
      expect(Problem.parse(p)).toEqual(p);
      expect(p.status).toBe(PROBLEMS[code].status);
      expect(p.type).toBe(`https://levyrail.com/problems/${code}`);
    }
    expect(problem("idempotency_key_in_flight").status).toBe(409);
    expect(problem("tax_quote_unavailable")).toMatchObject({ status: 503, retryable: true });
  });
  it("refuses a status that does not fit the code", () => {
    expect(Problem.safeParse({ ...problem("not_found"), status: 400 }).success).toBe(false);
  });
});

describe("Idempotency-Key", () => {
  it("parses the structured-field string", () => {
    expect(parseIdempotencyKey('"8e03978e-40d5-43e8-bc93-6894a57f9324"')).toEqual({
      ok: true,
      key: "8e03978e-40d5-43e8-bc93-6894a57f9324",
    });
    expect(parseIdempotencyKey(undefined)).toMatchObject({
      ok: false,
      problem: { code: "idempotency_key_missing", status: 400 },
    });
    expect(parseIdempotencyKey("unquoted")).toMatchObject({
      ok: false,
      problem: { code: "validation_failed" },
    });
  });
  it("fingerprints ignore key order", () => {
    const a = requestFingerprint("post", "/v1/quotes", { a: 1, b: { c: "x", d: [1, 2] } });
    expect(requestFingerprint("POST", "/v1/quotes", { b: { d: [1, 2], c: "x" }, a: 1 })).toBe(a);
    expect(requestFingerprint("POST", "/v1/quotes", { a: 2, b: { c: "x", d: [1, 2] } })).not.toBe(
      a,
    );
  });
  it("compares a repeated key", () => {
    expect(compareIdempotent({ fingerprint: "f", state: "completed" }, "f")).toEqual({
      outcome: "replay",
    });
    expect(compareIdempotent({ fingerprint: "f", state: "completed" }, "g")).toMatchObject({
      outcome: "mismatch",
      problem: { status: 422 },
    });
    expect(compareIdempotent({ fingerprint: "f", state: "in_flight" }, "f")).toMatchObject({
      outcome: "in_flight",
      problem: { status: 409 },
    });
  });
});

describe("Standard Webhooks", () => {
  const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const old = "whsec_" + Buffer.alloc(32, 7).toString("base64");
  const payload =
    '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}';
  const id = "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W";
  const ts = 1674087231;
  const now = new Date(ts * 1000);

  it("matches the official standardwebhooks library both ways", () => {
    const ours = signWebhook({ id, timestamp: ts, payload, secrets: [secret] });
    const ref = new Webhook(secret).sign(id, now, payload);
    expect(ours["webhook-signature"]).toBe(ref);
    // The reference verifier checks against the real clock: sign for now.
    const t = Math.floor(Date.now() / 1000);
    const live = signWebhook({ id, timestamp: t, payload, secrets: [secret] });
    expect(() => new Webhook(secret).verify(payload, live)).not.toThrow();
    const refHeaders = {
      "webhook-id": id,
      "webhook-timestamp": String(ts),
      "webhook-signature": ref,
    };
    expect(verifyWebhook(refHeaders, payload, [secret], now)).toEqual({
      ok: true,
      id,
      timestamp: ts,
    });
  });

  it("accepts any of several signatures (key rotation)", () => {
    const h = signWebhook({ id, timestamp: ts, payload, secrets: [old, secret] });
    expect(h["webhook-signature"]?.split(" ")).toHaveLength(2);
    expect(verifyWebhook(h, payload, [secret], now).ok).toBe(true);
  });

  it.each([
    [
      "one byte changed",
      (h: Record<string, string>) => ({
        h,
        p: payload.replace("contact", "Contact"),
        s: [secret],
        n: now,
      }),
    ],
    ["wrong secret", (h: Record<string, string>) => ({ h, p: payload, s: [old], n: now })],
    [
      "timestamp too old",
      (h: Record<string, string>) => ({
        h,
        p: payload,
        s: [secret],
        n: new Date((ts + 301) * 1000),
      }),
    ],
    [
      "timestamp in the future",
      (h: Record<string, string>) => ({
        h,
        p: payload,
        s: [secret],
        n: new Date((ts - 301) * 1000),
      }),
    ],
    ["missing headers", () => ({ h: {}, p: payload, s: [secret], n: now })],
  ])("rejects %s", (_n, make) => {
    const { h, p, s, n } = make(signWebhook({ id, timestamp: ts, payload, secrets: [secret] }));
    expect(verifyWebhook(h, p, s, n).ok).toBe(false);
  });
});
