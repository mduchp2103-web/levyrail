import { readFileSync } from "node:fs";
import { validatePaymentRequired } from "@x402/core/schemas";
import { Ajv2020 } from "ajv/dist/2020.js";
import { type JSONWebKeySet, exportJWK, generateKeyPair } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CONTRACT_SCHEMAS,
  EvidenceReceipt,
  FallbackPolicy,
  LEVYRAIL_TAX,
  PaymentSettledData,
  Quote,
  QuoteRequest,
  type QuoteLifecycle,
  bindQuote,
  buildLevyrailPaymentRequired,
  checkPaymentAgainstQuote,
  checkTaxInfoVersion,
  contractJsonSchemas,
  decideFallback,
  findOption,
  levyrailTaxInfoSchema,
  nextQuoteState,
  quoteMatchesRequest,
  sha256Hex,
  signQuote,
  verifyQuote,
} from "../src/index.js";
import {
  BASE,
  PAY_TO_BASE,
  PAY_TO_SOL,
  SOLANA,
  USDC_BASE,
  USDC_SOL,
  baseOption,
  plQuote,
} from "./quote-fixtures.js";

const NOW = new Date("2027-03-04T10:16:00Z");

describe("1. quote money model (PL B2C 23%)", () => {
  it("the V2.1 example passes: 24600 = 20000 net + 4600 tax, display 0.0246, tax side in PLN", () => {
    const q = Quote.parse(plQuote());
    expect(q.options[0]?.payment.display).toBe("0.0246");
    expect(q.options[0]?.tax).toMatchObject({
      tax_currency: "PLN",
      rate: "0.23",
      fx: { rate: "3.6512" },
      valuation: { peg: "USD" },
    });
  });
  it.each([
    [
      "amount_atomic not net + tax",
      { payment: { ...baseOption.payment, amount_atomic: "24601", display: "0.024601" } },
      /net \+ tax exactly/,
    ],
    ["display not exact", { payment: { ...baseOption.payment, display: "0.02460" } }, /display/],
    [
      "tax_amount not base × rate",
      { tax: { ...baseOption.tax, tax_amount: "0.0168" } },
      /taxable_base × rate/,
    ],
    [
      "base not net × valuation × fx",
      { tax: { ...baseOption.tax, taxable_base: "0.073", tax_amount: "0.01679" } },
      /net × valuation.rate × fx.rate/,
    ],
    [
      "rate written as a percent",
      { tax: { ...baseOption.tax, rate: "23%" } },
      /canonical exact decimal/,
    ],
    ["a JSON number", { price_split: { net: 0.02, tax: "0.0046" } }, /string|expected/],
  ])("refuses %s", (_n, change, reason) => {
    const res = Quote.safeParse(plQuote({ options: [{ ...baseOption, ...change } as never] }));
    expect(res.success).toBe(false);
    expect(JSON.stringify(res.error?.issues)).toMatch(reason);
  });
});

describe("7. reverse charge needs a verified buyer status", () => {
  const rc = {
    mechanism: "reverse_charge" as const,
    vat_category: "AE" as const,
    exemption_reason_code: "VATEX-EU-AE" as const,
    liability_role: "reverse_charge_buyer" as const,
    options: [
      {
        ...baseOption,
        payment: { ...baseOption.payment, amount_atomic: "20000", display: "0.02" },
        price_split: { net: "0.02", tax: "0" },
        tax: { ...baseOption.tax, tax_amount: "0", rate: "0" },
      },
    ],
  };
  it("is refused with buyer_status_basis none", () => {
    expect(Quote.safeParse(plQuote(rc)).success).toBe(false);
  });
  it("is accepted with a TaxProfile, and a declared tax id alone cannot get there", () => {
    const token = "tp_opaque_token";
    const q = Quote.parse(
      plQuote({ ...rc, buyer_status_basis: "tax_profile", tax_profile_ref: sha256Hex(token) }),
    );
    const request = QuoteRequest.parse({
      resource: "https://api.example.com/weather",
      supply_type: "electronic_service",
      price_includes_tax: false,
      options: [
        {
          scheme: "exact",
          network: BASE,
          asset_id: `${BASE}/erc20:${USDC_BASE}`,
          decimals: 6,
          pay_to: `${BASE}:${PAY_TO_BASE}`,
          price_atomic: "20000",
        },
      ],
      buyer_evidence: { ip_country: "PL", declared_country: "PL" },
      tax_profile_token: null,
      declared_tax_id: "PL5260001246",
      requested_at: "2027-03-04T10:15:00Z",
    });
    expect(quoteMatchesRequest(request, q)).toContain(
      "buyer_status_basis tax_profile without a TaxProfile in the request",
    );
    expect(quoteMatchesRequest({ ...request, tax_profile_token: token }, q)).toEqual([]);
  });
  it("requests never carry an IP address", () => {
    expect(
      QuoteRequest.shape.buyer_evidence.safeParse({
        ip_country: "203.0.113.7",
        declared_country: null,
      }).success,
    ).toBe(false);
  });
});

describe("2-3. PaymentRequired with the levyrail-tax extension", () => {
  const accepts = [
    { scheme: "exact", network: SOLANA, asset: USDC_SOL, payTo: PAY_TO_SOL, maxTimeoutSeconds: 60 },
    {
      scheme: "exact",
      network: BASE,
      asset: USDC_BASE.toLowerCase(),
      payTo: PAY_TO_BASE,
      maxTimeoutSeconds: 60,
      extra: { name: "USD Coin", version: "2" },
    },
  ];
  const pr = buildLevyrailPaymentRequired({
    resource: { url: "https://api.example.com/weather" },
    accepts,
    quote: plQuote(),
    jws: "aaa.bbb.ccc",
    acceptsTaxProfile: true,
  });

  it("passes the official x402 SDK validator", () => {
    expect(() => validatePaymentRequired(pr)).not.toThrow();
    expect(pr.accepts.map((a) => a.amount)).toEqual(["24600", "24600"]);
  });
  it("the SDK refuses it without resource or maxTimeoutSeconds", () => {
    const noResource: Record<string, unknown> = { ...pr };
    delete noResource.resource;
    expect(() => validatePaymentRequired(noResource)).toThrow();
    const noTimeout = {
      ...pr,
      accepts: pr.accepts.map((a) => {
        const copy: Record<string, unknown> = { ...a };
        delete copy.maxTimeoutSeconds;
        return copy;
      }),
    };
    expect(() => validatePaymentRequired(noTimeout)).toThrow();
  });
  it("extension has info and schema; the schema accepts good info and refuses bad info (ajv)", () => {
    const ext = pr.extensions[LEVYRAIL_TAX];
    expect(Object.keys(ext).sort()).toEqual(["info", "schema"]);
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile(levyrailTaxInfoSchema());
    expect(validate(ext.info)).toBe(true);
    expect(validate({ ...ext.info, rate: 0.23 })).toBe(false);
    expect(validate({ ...ext.info, version: "2" })).toBe(false);
    // An extension entry without info or schema is not what the spec requires.
    const ExtensionEntry = z.object({
      info: z.record(z.string(), z.unknown()),
      schema: z.record(z.string(), z.unknown()),
    });
    expect(ExtensionEntry.safeParse(ext).success).toBe(true);
    expect(ExtensionEntry.safeParse({ schema: ext.schema }).success).toBe(false);
    expect(ExtensionEntry.safeParse({ info: ext.info }).success).toBe(false);
  });
  it("matches options to accepts[] by field, whatever the order", () => {
    const q = plQuote();
    expect(findOption(q, { network: SOLANA, asset: USDC_SOL, payTo: PAY_TO_SOL })).toBe(1);
    expect(
      findOption(q, {
        network: BASE,
        asset: USDC_BASE.toLowerCase(),
        payTo: PAY_TO_BASE.toLowerCase(),
      }),
    ).toBe(0);
    const reversed = plQuote({ options: [...q.options].reverse() });
    expect(findOption(reversed, { network: SOLANA, asset: USDC_SOL, payTo: PAY_TO_SOL })).toBe(0);
  });
  it("unknown extension versions are refused", () => {
    expect(checkTaxInfoVersion({ version: "1" })).toEqual({ ok: true });
    expect(checkTaxInfoVersion({ version: "2" })).toMatchObject({
      ok: false,
      problem: { code: "extension_version_unsupported" },
    });
  });
});

describe("4. signed quotes (JWS, Ed25519)", () => {
  let jwks: JSONWebKeySet;
  let jws: string;
  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair("Ed25519", { extractable: true });
    jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: "lr-2027-1", alg: "Ed25519" }] };
    jws = await signQuote(plQuote(), privateKey, "lr-2027-1");
  });
  it("signs with alg Ed25519 and kid; verifies", async () => {
    const header = JSON.parse(
      Buffer.from(jws.split(".")[0] ?? "", "base64url").toString(),
    ) as unknown;
    expect(header).toEqual({ alg: "Ed25519", kid: "lr-2027-1" });
    expect(await verifyQuote(jws, jwks, NOW)).toMatchObject({
      ok: true,
      kid: "lr-2027-1",
      quote: { quote_id: plQuote().quote_id },
    });
  });
  it.each([
    [
      "one byte changed",
      (j: string) => `${j.slice(0, -2)}${j.at(-2) === "A" ? "B" : "A"}${j.slice(-1)}`,
      "bad_signature",
    ],
    ["unknown kid", (j: string) => j, "unknown_kid", { keys: [] }],
  ])("refuses %s", async (_n, change, reason, keys?: JSONWebKeySet) => {
    expect(await verifyQuote(change(jws), keys ?? jwks, NOW)).toMatchObject({ ok: false, reason });
  });
  it("refuses an expired quote, another alg and a payload outside the schema", async () => {
    expect(await verifyQuote(jws, jwks, new Date("2027-03-04T10:20:06Z"))).toMatchObject({
      ok: false,
      reason: "expired",
    });
    expect(await verifyQuote(jws, jwks, new Date("2027-03-04T10:20:04Z"))).toMatchObject({
      ok: true,
    });
    const [, p, s] = jws.split(".");
    const otherAlg = `${Buffer.from(JSON.stringify({ alg: "EdDSA", kid: "lr-2027-1" })).toString("base64url")}.${p ?? ""}.${s ?? ""}`;
    expect(await verifyQuote(otherAlg, jwks, NOW)).toMatchObject({ ok: false, reason: "bad_alg" });
    const { privateKey } = await generateKeyPair("Ed25519");
    await expect(
      signQuote({ ...plQuote(), mechanism: "nonsense" } as never, privateKey, "k"),
    ).rejects.toThrow();
  });
});

describe("5. quote lifecycle", () => {
  const q = plQuote();
  const at = (state: QuoteLifecycle["state"], uses = 0): QuoteLifecycle => ({ state, uses });
  it("allows exactly the documented transitions", () => {
    const ok = (s: QuoteLifecycle, e: Parameters<typeof nextQuoteState>[1]) =>
      nextQuoteState(s, e, q, NOW).ok;
    expect(ok(at("created"), "validate")).toBe(true);
    expect(ok(at("created"), "issue")).toBe(false);
    expect(ok(at("validated"), "issue")).toBe(true);
    expect(ok(at("issued"), "bind")).toBe(true);
    expect(ok(at("issued"), "expire")).toBe(true);
    expect(ok(at("issued"), "consume")).toBe(false);
    expect(ok(at("bound", 1), "consume")).toBe(true);
    for (const s of ["created", "validated", "issued", "bound"] as const)
      expect(ok(at(s, 1), "void")).toBe(true);
    for (const s of ["consumed", "expired", "voided"] as const) {
      for (const e of ["validate", "issue", "bind", "consume", "expire", "void"] as const)
        expect(ok(at(s), e)).toBe(false);
    }
    expect(nextQuoteState(at("issued"), "bind", q, new Date("2027-03-04T10:21:00Z"))).toEqual({
      ok: false,
      reason: "expired",
    });
  });
  it("single_use bound twice → already_bound, needs_review QUOTE_REUSED", () => {
    const req = {
      quote: "x.y.z",
      option_index: 0,
      payment: {
        protocol: "x402" as const,
        network: BASE,
        transaction: "0xabc",
        asset_id: baseOption.payment.asset_id,
        amount_atomic: "24600",
        payer: `${BASE}:0x857b06519E91e3A54538791bDbb0E22373e36b66`,
        pay_to: baseOption.pay_to,
        settled_at: "2027-03-04T10:16:00Z",
      },
    };
    const first = bindQuote(q, at("issued"), req, NOW);
    expect(first.result.outcome).toBe("bound");
    const second = bindQuote(q, first.next, req, NOW);
    expect(second.result).toMatchObject({
      outcome: "already_bound",
      determination_status: "needs_review",
      review_reasons: ["QUOTE_REUSED"],
    });
    expect(
      bindQuote(
        q,
        at("issued"),
        { ...req, payment: { ...req.payment, amount_atomic: "20000" } },
        NOW,
      ).result.outcome,
    ).toBe("amount_mismatch");
    expect(bindQuote(q, at("issued"), req, NOW, "b".repeat(64)).result.outcome).toBe(
      "snapshot_mismatch",
    );
  });
  it("multi_use stops at max_uses", () => {
    const m = plQuote({ use_policy: "multi_use", max_uses: 3 });
    let s: QuoteLifecycle = at("issued");
    for (let i = 0; i < 3; i++) {
      const step = nextQuoteState(s, "bind", m, NOW);
      expect(step.ok).toBe(true);
      if (step.ok) s = step.next;
    }
    expect(s.uses).toBe(3);
    expect(nextQuoteState(s, "bind", m, NOW)).toEqual({ ok: false, reason: "already_bound" });
    expect(Quote.safeParse(plQuote({ use_policy: "multi_use", max_uses: null })).success).toBe(
      false,
    );
  });
});

describe("6. checkPaymentAgainstQuote", () => {
  const q = plQuote();
  const accepted = { network: BASE, asset: USDC_BASE, payTo: PAY_TO_BASE, amount: "24600" };
  it.each([
    ["a match", accepted, NOW, null, { ok: true, option_index: 0 }],
    [
      "another amount",
      { ...accepted, amount: "20000" },
      NOW,
      null,
      { ok: false, reason: "amount_mismatch" },
    ],
    [
      "another asset",
      { ...accepted, asset: "0x0000000000000000000000000000000000000001" },
      NOW,
      null,
      { ok: false, reason: "asset_mismatch" },
    ],
    [
      "another payTo",
      { ...accepted, payTo: "0x0000000000000000000000000000000000000002" },
      NOW,
      null,
      { ok: false, reason: "pay_to_mismatch" },
    ],
    [
      "after expiry",
      accepted,
      new Date("2027-03-04T10:20:01Z"),
      null,
      { ok: false, reason: "expired" },
    ],
    [
      "a different TaxProfile",
      accepted,
      NOW,
      "c".repeat(64),
      { ok: false, reason: "tax_profile_mismatch" },
    ],
  ])("%s", (_n, a, now, ref, expected) => {
    expect(checkPaymentAgainstQuote(q, a, now, ref)).toEqual(expected);
  });
});

describe("8. fallback policy", () => {
  const gross = {
    match: { jurisdiction: "PL", buyer_type: "b2c", supply_type: "*" },
    action: "gross_fallback",
    gross_prices: [
      {
        network: BASE,
        asset_id: baseOption.payment.asset_id,
        pay_to: baseOption.pay_to,
        amount_atomic: "24600",
        net_atomic: "20000",
      },
    ],
    approved_by: "founder@example.com",
    approved_at: "2027-03-01T00:00:00Z",
    risk_limit: {
      max_count_per_day: 100,
      max_total_per_day: [{ asset_id: baseOption.payment.asset_id, amount_atomic: "10000000" }],
    },
  };
  it("no matching rule → block; a matching gross rule → gross_fallback; safety cases → block", () => {
    const policy = FallbackPolicy.parse({ policy_ref: "pol_1", rules: [gross] });
    const ctx = {
      jurisdiction: "PL",
      buyer_type: "b2c" as const,
      supply_type: "electronic_service",
    };
    expect(decideFallback(policy, "levyrail_timeout", { ...ctx, jurisdiction: "DE" }).action).toBe(
      "block",
    );
    expect(decideFallback(policy, "levyrail_timeout", ctx).action).toBe("gross_fallback");
    expect(decideFallback(policy, "quote_signature_invalid", ctx).action).toBe("block");
    expect(decideFallback(policy, "jwks_unavailable", ctx).action).toBe("block");
    expect(decideFallback(null, "levyrail_5xx", ctx).action).toBe("block");
  });
  it("refuses a consumer fallback at or below the net price, and one without approval", () => {
    const atNet = {
      ...gross,
      gross_prices: [{ ...gross.gross_prices[0], amount_atomic: "20000" }],
    };
    expect(FallbackPolicy.safeParse({ policy_ref: "p", rules: [atNet] }).success).toBe(false);
    expect(
      FallbackPolicy.safeParse({
        policy_ref: "p",
        rules: [{ ...atNet, match: { ...atNet.match, buyer_type: "b2b" } }],
      }).success,
    ).toBe(true);
    const unapproved: Record<string, unknown> = { ...gross };
    delete unapproved.approved_by;
    expect(FallbackPolicy.safeParse({ policy_ref: "p", rules: [unapproved] }).success).toBe(false);
  });
});

describe("evidence receipt and payment.settled", () => {
  it("receipt says it is not an invoice and has no buyer data", () => {
    const r = {
      document_type: "levyrail.evidence_receipt",
      is_tax_invoice: false,
      statement: "Not a tax invoice. Not proof that tax was correctly determined.",
      receipt_id: "rcpt_1",
      issued_at: "2027-03-04T10:16:01Z",
      quote_id: plQuote().quote_id,
      determination_id: null,
      payment: { network: BASE, tx_hash: "0xabc" },
      invoice_status: "not_started",
      hash_alg: "sha-256/jcs",
      record_hash: "d".repeat(64),
    };
    expect(EvidenceReceipt.safeParse(r).success).toBe(true);
    expect(EvidenceReceipt.safeParse({ ...r, is_tax_invoice: true }).success).toBe(false);
    expect(EvidenceReceipt.safeParse({ ...r, buyer_tax_id: "PL1" }).success).toBe(false);
  });
  it("payment.settled data carries amounts as strings and quote outcome", () => {
    const d = {
      protocol: { name: "x402", version: 2, scheme: "exact" },
      payment: {
        amount: { value: "24600", asset: baseOption.payment.asset_id, decimals: 6 },
        network: BASE,
        payer: `${BASE}:0x857b06519E91e3A54538791bDbb0E22373e36b66`,
        payee: baseOption.pay_to,
        transaction_ref: { tx_hash: "0xabc", log_index: null, finality_state: "confirmed" },
      },
      quote_id: plQuote().quote_id,
      option_index: 0,
      tax_profile_applied: false,
      quote_outcome: "bound",
      commercial_context: { resource: "https://api.example.com/weather" },
      evidence: { ip_country: "PL", declared_country: null, declared_tax_id: null },
      evidence_refs: [],
    };
    expect(PaymentSettledData.safeParse(d).success).toBe(true);
    expect(
      PaymentSettledData.safeParse({
        ...d,
        payment: { ...d.payment, amount: { ...d.payment.amount, value: 24600 } },
      }).success,
    ).toBe(false);
  });
});

describe("9. JSON Schemas", () => {
  const generated = contractJsonSchemas();
  it("files on disk match a fresh generation (run contracts:schemas)", () => {
    for (const [file, text] of Object.entries(generated)) {
      const onDisk = readFileSync(new URL(`../schemas/${file}`, import.meta.url), "utf8");
      expect(JSON.parse(onDisk)).toEqual(JSON.parse(text));
    }
    expect(Object.keys(generated)).toHaveLength(Object.keys(CONTRACT_SCHEMAS).length);
  });
  it("no money field anywhere allows a JSON number", () => {
    const MONEY = /^(amount.*|value|net|tax.*|price.*|gross.*|rate)$/;
    const bad: string[] = [];
    const walk = (node: unknown, path: string, key: string | null) => {
      if (Array.isArray(node)) {
        node.forEach((n, i) => {
          walk(n, `${path}[${String(i)}]`, key);
        });
        return;
      }
      if (typeof node !== "object" || node === null) return;
      const o = node as Record<string, unknown>;
      if (key !== null && MONEY.test(key)) {
        const text = JSON.stringify(o);
        if (/"type":"(number|integer)"/.test(text) && !/"type":"object"/.test(text)) bad.push(path);
      }
      for (const [k, v] of Object.entries(o)) {
        if (k === "properties" && typeof v === "object" && v !== null) {
          for (const [pk, pv] of Object.entries(v)) walk(pv, `${path}.${pk}`, pk);
        } else walk(v, `${path}/${k}`, null);
      }
    };
    for (const [file, text] of Object.entries(generated)) walk(JSON.parse(text), file, null);
    expect(bad).toEqual([]);
  });
});
