import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  evidence,
  identifiers,
  observations,
  parties,
  partyTaxIds,
  transactions,
} from "@levyrail/db";
import { type X402Event, buildEvent, signDelivery } from "@levyrail/x402-middleware";

type SettleResultContext = Parameters<typeof buildEvent>[0];
import { type X402Delivery, verifyDelivery, x402Connector } from "../src/index.js";
import { type TestDb, freshDb } from "./helpers.js";

const SECRET = "whsec_test";
const NOW = new Date("2027-03-04T10:15:00.000Z");
const connector = x402Connector({ secret: SECRET, now: () => NOW });

interface Fixture {
  _spec: { x402Version: number; specCommit: string };
  paymentPayload: SettleResultContext["paymentPayload"];
  settleResponse: SettleResultContext["result"];
}
const fixture = (name: string): Fixture =>
  JSON.parse(
    readFileSync(new URL(`fixtures/x402/${name}.json`, import.meta.url), "utf8"),
  ) as Fixture;

/** What the middleware sends for a fixture: built by its own `buildEvent`, from request headers. */
function eventFor(f: Fixture, headers: Record<string, string> = {}): X402Event {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const ctx = {
    paymentPayload: f.paymentPayload,
    requirements: f.paymentPayload.accepted,
    declaredExtensions: {},
    phase: "after-handler",
    result: f.settleResponse,
    transportContext: {
      request: {
        adapter: { getHeader: (n: string) => lower[n.toLowerCase()], getUrl: () => "" },
        path: "/",
        method: "GET",
      },
    },
  } as unknown as SettleResultContext;
  const e = buildEvent(ctx, headers["CF-IPCountry"] ?? null, NOW);
  if (e === undefined) throw new Error("no event");
  return e;
}

const deliver = (event: unknown, at: Date = NOW, secret = SECRET): X402Delivery =>
  signDelivery(secret, JSON.stringify(event), at);

let t: TestDb;
let org: string;
beforeEach(async () => {
  t = await freshDb();
  org = await t.createOrg("Seller");
});

describe("fixtures follow the current x402 spec", () => {
  it.each(["base-usdc", "solana-usdc"])("%s is x402 v2", (name) => {
    const f = fixture(name);
    expect(f._spec.x402Version).toBe(2);
    expect(f.paymentPayload.x402Version).toBe(2);
    expect(f.paymentPayload.accepted.network).toMatch(/^(eip155|solana):/);
  });
});

describe("3. signature and timestamp", () => {
  const body = deliver(eventFor(fixture("base-usdc")));
  it("accepts a correct signature", () => {
    expect(verifyDelivery(body, SECRET, NOW)).toBeUndefined();
    expect(
      verifyDelivery(deliver({ a: 1 }, new Date(NOW.getTime() - 299_000)), SECRET, NOW),
    ).toBeUndefined();
  });
  it.each([
    ["wrong secret", deliver({ a: 1 }, NOW, "other"), /does not match/],
    ["tampered body", { ...body, body: body.body.replace("10000", "10001") }, /does not match/],
    [
      "older than 5 minutes",
      deliver({ a: 1 }, new Date(NOW.getTime() - 301_000)),
      /more than 5 minutes/,
    ],
    [
      "more than 5 minutes ahead",
      deliver({ a: 1 }, new Date(NOW.getTime() + 301_000)),
      /more than 5 minutes/,
    ],
    ["no headers", { body: "{}", headers: {} }, /missing/],
  ])("rejects %s", async (_n, d, reason) => {
    expect(verifyDelivery(d, SECRET, NOW)).toMatch(reason);
    await expect(t.ingestAs(org, connector, d)).rejects.toThrow(reason);
    expect((await t.counts()).raw_events).toBe(0);
  });
});

describe("4. x402 connector on PGlite", () => {
  it("Base USDC: transaction, wallet, self-declared tax id and evidence", async () => {
    const event = eventFor(fixture("base-usdc"), {
      "CF-IPCountry": "DE",
      "X-Buyer-Country": "DE",
      "X-Buyer-Tax-Id": "DE 123456789",
      "X-Forwarded-For": "198.51.100.23",
    });
    const d = deliver(event);
    expect(d.body).not.toContain("198.51.100"); // 2. no IP address
    expect(d.body).not.toContain("ticker=ACME"); // no query string
    const [r] = await t.ingestAs(org, connector, d);
    expect(r).toMatchObject({ status: "created", warnings: [] });

    const [tx] = await t.db.select().from(transactions);
    expect(tx).toMatchObject({
      rail: "x402",
      externalRef: "eip155:8453:0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
      amountMinor: 10_000n,
      assetId: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      assetRegistryVersion: "2026-11-18.1",
      assetDecimals: 6,
      kind: "sale",
      occurredAt: NOW,
    });
    const [obs] = await t.db.select().from(observations);
    expect(obs).toMatchObject({
      source: "middleware",
      correlationKeys: {
        tx_hash: "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
        network: "eip155:8453",
        payer: "0x857b06519e91e3a54538791bdbb0e22373e36b66",
        nonce: "0xf3746613c2d920b5fdabc0856f2aeb2d4f88ee6037b8cc5d04a71a4462f13480",
      },
    });
    const [party] = await t.db.select().from(parties);
    expect(party).toMatchObject({ kind: "unknown", countryCode: "DE" });
    expect(tx?.buyerPartyId).toBe(party?.id);
    expect(await t.db.select().from(identifiers)).toMatchObject([
      {
        partyId: party?.id,
        kind: "wallet",
        namespace: "eip155:8453",
        value: "0x857b06519e91e3a54538791bdbb0e22373e36b66",
        proofKind: "none",
      },
    ]);
    expect(await t.db.select().from(partyTaxIds)).toMatchObject([
      {
        partyId: party?.id,
        jurisdictionCode: "DE",
        taxId: "DE123456789",
        validationStatus: "unverified",
      },
    ]);
    const ev = await t.db
      .select()
      .from(evidence)
      .where(eq(evidence.transactionId, tx?.id ?? ""));
    expect(ev.map((e) => [e.kind, e.value, e.source]).sort()).toEqual([
      ["declared_country", "DE", "buyer_header"],
      ["ip_country", "DE", "x402_middleware"],
    ]);
  });

  it("Solana USDC: amount in the smallest unit, wallet under the Solana network", async () => {
    const [r] = await t.ingestAs(org, connector, deliver(eventFor(fixture("solana-usdc"))));
    expect(r?.status).toBe("created");
    const [tx] = await t.db.select().from(transactions);
    expect(tx).toMatchObject({
      externalRef:
        "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW",
      amountMinor: 1000n,
      assetId:
        "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      assetRegistryVersion: "2026-11-18.1",
      assetDecimals: 6,
    });
    expect(await t.db.select().from(identifiers)).toMatchObject([
      {
        namespace: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        value: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
      },
    ]);
    expect((await t.db.select().from(observations))[0]?.correlationKeys).toEqual({
      tx_hash:
        "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW",
      network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      payer: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
    });
  });

  it("the same event sent again (a retry, signed anew) is duplicate", async () => {
    const event = eventFor(fixture("base-usdc"));
    await t.ingestAs(org, connector, deliver(event));
    const before = await t.counts();
    const later = new Date(NOW.getTime() + 60_000);
    const retry = x402Connector({ secret: SECRET, now: () => later });
    const [r] = await t.ingestAs(org, retry, deliver(event, later));
    expect(r?.status).toBe("duplicate");
    expect(await t.counts()).toEqual(before);
  });

  it.each([
    [
      "an unknown asset",
      { asset: "0x0000000000000000000000000000000000000001" },
      /not a known asset; decimals are not guessed/,
    ],
    [
      "a testnet asset",
      { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
      /not a known asset/,
    ],
  ])("%s is invalid", async (_n, over, reason) => {
    const f = fixture("base-usdc");
    const accepted = { ...f.paymentPayload.accepted, ...over } as typeof f.paymentPayload.accepted;
    const event = eventFor({
      ...f,
      paymentPayload: { ...f.paymentPayload, accepted },
      settleResponse: { ...f.settleResponse, network: accepted.network },
    });
    const [r] = await t.ingestAs(org, connector, deliver(event));
    expect(r?.status).toBe("invalid");
    expect(r?.reasons.join("\n")).toMatch(reason);
    expect((await t.counts()).transactions).toBe(0);
  });

  it.each([
    [
      "amount as a number",
      (e: X402Event) => ({ ...e, settlement: { ...e.settlement, amount: 10000 } }),
      /settlement.amount: must be a string/,
    ],
    [
      "settled amount above the authorised one",
      (e: X402Event) => ({ ...e, settlement: { ...e.settlement, amount: "10001" } }),
      /must equal requirements.amount/,
    ],
    [
      "an unknown field",
      (e: X402Event) => ({ ...e, ip: "203.0.113.7" }),
      /event.ip: unknown field/,
    ],
    [
      "a non-ISO country",
      (e: X402Event) => ({ ...e, evidence: { ...e.evidence, ip_country: "EU" } }),
      /evidence.ip_country/,
    ],
  ])("%s is invalid", async (_n, change, reason) => {
    const [r] = await t.ingestAs(org, connector, deliver(change(eventFor(fixture("base-usdc")))));
    expect(r?.status).toBe("invalid");
    expect(r?.reasons.join("\n")).toMatch(reason);
  });

  it("a tax id without a declared country is not filed, with a warning", async () => {
    const event = eventFor(fixture("base-usdc"), { "X-Buyer-Tax-Id": "123456789" });
    const [r] = await t.ingestAs(org, connector, deliver(event));
    expect(r?.status).toBe("created");
    expect(r?.warnings).toEqual([
      "evidence.declared_tax_id: ignored, no declared country to file it under",
    ]);
    expect((await t.counts()).party_tax_ids).toBe(0);
  });
});
