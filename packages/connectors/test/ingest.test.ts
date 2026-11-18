import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  agents,
  evidence,
  identifiers,
  observations,
  parties,
  partyTaxIds,
  rawEvents,
  transactions,
} from "@levyrail/db";
import { genericJsonConnector as json, payloadHash } from "../src/index.js";
import { type TestDb, batch, freshDb, sale } from "./helpers.js";

let t: TestDb;
let orgA: string;
let orgB: string;
beforeEach(async () => {
  t = await freshDb();
  orgA = await t.createOrg("A");
  orgB = await t.createOrg("B");
});

const statuses = (rs: { status: string }[]) => rs.map((r) => r.status);

describe("1. a valid JSON batch", () => {
  it("writes raw_events, transactions, observations, evidence, parties, tax ids, identifiers", async () => {
    const input = batch(sale("order-1"), sale("order-2", { amount: "1.5" }));
    const rs = await t.ingestAs(orgA, json, input);
    expect(statuses(rs)).toEqual(["created", "created"]);
    expect(await t.counts()).toEqual({
      raw_events: 2,
      transactions: 2,
      observations: 2,
      evidence: 2,
      parties: 1,
      party_tax_ids: 1,
      identifiers: 1,
      agents: 1,
    });

    const [tx] = await t.db
      .select()
      .from(transactions)
      .where(eq(transactions.externalRef, "order-1"));
    expect(tx).toMatchObject({
      orgId: orgA,
      rail: "generic",
      amountMinor: 20_000n,
      assetId: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      assetRegistryVersion: "2026-11-18.1",
      assetDecimals: 6,
      kind: "sale",
      supplyType: "electronic_service",
      occurredAt: new Date("2027-03-04T10:15:00.000Z"),
    });
    const [tx2] = await t.db
      .select()
      .from(transactions)
      .where(eq(transactions.externalRef, "order-2"));
    expect(tx2?.amountMinor).toBe(1_500_000n);

    const [raw] = await t.db
      .select()
      .from(rawEvents)
      .where(eq(rawEvents.sourceRef, `${orgA}:order-1`));
    expect(raw?.payloadHash).toBe(payloadHash((input.transactions as unknown[])[0]));
    const [obs] = await t.db
      .select()
      .from(observations)
      .where(eq(observations.rawEventId, raw?.id ?? ""));
    expect(obs).toMatchObject({
      transactionId: tx?.id,
      source: "generic",
      correlationKeys: { tx_hash: "0xhash-order-1" },
    });

    const [party] = await t.db.select().from(parties);
    expect(party).toMatchObject({
      orgId: orgA,
      kind: "business",
      countryCode: "DE",
      displayName: "Beispiel GmbH",
    });
    expect(tx?.buyerPartyId).toBe(party?.id);
    expect(await t.db.select().from(partyTaxIds)).toMatchObject([
      {
        partyId: party?.id,
        jurisdictionCode: "DE",
        taxId: "DE123456789",
        validationStatus: "unverified",
      },
    ]);
    expect(await t.db.select().from(identifiers)).toMatchObject([
      {
        partyId: party?.id,
        kind: "wallet",
        namespace: "eip155:8453",
        value: "0x00000000000000000000000000000000000000aa",
      },
    ]);
    const [agent] = await t.db.select().from(agents);
    expect(agent).toMatchObject({
      ownerPartyId: party?.id,
      externalRef: "agent-1",
      source: "other",
    });
    expect(tx?.agentId).toBe(agent?.id);
    expect(
      await t.db
        .select()
        .from(evidence)
        .where(eq(evidence.transactionId, tx?.id ?? "")),
    ).toMatchObject([{ kind: "ip_country", value: "DE", source: "seller_api" }]);
  });

  it("accepts JSON text and stores occurred_at in UTC", async () => {
    const text = JSON.stringify(batch(sale("tz", { occurred_at: "2027-03-04T12:15:00+02:00" })));
    expect(statuses(await t.ingestAs(orgA, json, text))).toEqual(["created"]);
    const [tx] = await t.db.select().from(transactions);
    expect(tx?.occurredAt.toISOString()).toBe("2027-03-04T10:15:00.000Z");
  });
});

describe("2-4. sending again", () => {
  it("2. an identical batch is all duplicate and changes no row count", async () => {
    const input = batch(sale("order-1"), sale("order-2"), sale("order-3"));
    await t.ingestAs(orgA, json, input);
    const before = await t.counts();
    const rs = await t.ingestAs(orgA, json, structuredClone(input));
    expect(statuses(rs)).toEqual(["duplicate", "duplicate", "duplicate"]);
    expect(await t.counts()).toEqual(before);
  });

  it("3. a different payload with the same content is observed: one more observation", async () => {
    await t.ingestAs(orgA, json, batch(sale("order-1")));
    const before = await t.counts();
    const again = sale("order-1", {
      amount: "0.02", // same value, other spelling
      occurred_at: "2027-03-04T11:15:00+01:00", // same instant
      evidence: [
        { kind: "ip_country", value: "DE", source: "seller_api" }, // already on file
        { kind: "billing_country", value: "DE", source: "psp" },
      ],
      correlation_keys: { payment_id: "pay_1" },
    });
    const [r] = await t.ingestAs(orgA, json, batch(again));
    expect(r?.status).toBe("observed");
    expect(await t.counts()).toEqual({
      ...before,
      raw_events: before.raw_events + 1,
      observations: before.observations + 1,
      evidence: before.evidence + 1,
    });
    const obs = await t.db
      .select()
      .from(observations)
      .where(eq(observations.transactionId, r?.transactionId ?? ""));
    expect(obs.map((o) => o.correlationKeys)).toContainEqual({ payment_id: "pay_1" });
  });

  it("4. the same external_ref with another amount is a conflict; the transaction is unchanged", async () => {
    await t.ingestAs(orgA, json, batch(sale("order-1")));
    const [before] = await t.db.select().from(transactions);
    const counts = await t.counts();
    const [r] = await t.ingestAs(
      orgA,
      json,
      batch(sale("order-1", { amount: "0.03", kind: "sale" })),
    );
    expect(r).toMatchObject({
      status: "conflict",
      transactionId: before?.id,
      conflicts: [{ field: "amount", existing: "0.020000", received: "0.030000" }],
    });
    expect(await t.db.select().from(transactions)).toEqual([before]);
    // The raw event is kept as a record of what was received; nothing else is written.
    expect(await t.counts()).toEqual({ ...counts, raw_events: counts.raw_events + 1 });
  });

  it("4b. other fields that define a transaction also conflict", async () => {
    await t.ingestAs(orgA, json, batch(sale("order-1")));
    const [r] = await t.ingestAs(
      orgA,
      json,
      batch(
        sale("order-1", {
          occurred_at: "2027-03-05T10:15:00Z",
          asset: "eip155:8453/erc20:0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42",
        }),
      ),
    );
    expect(r?.conflicts?.map((c) => c.field)).toEqual(["asset", "occurred_at"]);
  });
});

describe("5. invalid events", () => {
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["amount as a JSON number", { amount: 0.02 }, /amount: must be a string/],
    [
      "more decimals than the asset",
      { amount: "0.0000001" },
      /amount: has more decimals than USDC/,
    ],
    ["negative amount", { amount: "-1.00" }, /amount: must be greater than zero/],
    ["zero amount", { amount: "0.000000" }, /amount: must be greater than zero/],
    [
      "occurred_at without time zone",
      { occurred_at: "2027-03-04T10:15:00" },
      /occurred_at: must be an RFC 3339/,
    ],
    [
      "unknown evidence kind",
      { evidence: [{ kind: "gps", value: "DE", source: "x" }] },
      /evidence\[0\]\.kind: must be one of/,
    ],
    [
      "lower-case country",
      { evidence: [{ kind: "ip_country", value: "de", source: "x" }] },
      /evidence\[0\]\.value: must be an upper-case ISO/,
    ],
    ["unknown field", { discount: "0.01" }, /transaction\.discount: unknown field/],
    [
      "unknown nested field",
      { buyer: { kind: "consumer", nickname: "x" } },
      /buyer\.nickname: unknown field/,
    ],
    ["asset as a symbol", { asset: "USDC" }, /asset: USDC is not in the asset registry/],
    [
      "asset not in the registry",
      { asset: "eip155:8453/erc20:0x0000000000000000000000000000000000000001" },
      /is not in the asset registry; decimals are not guessed/,
    ],
    [
      "wallet not CAIP-10",
      { buyer: { kind: "consumer", wallet: "base:0xab" } },
      /buyer\.wallet: is not a CAIP-10/,
    ],
    ["refund without refund_of", { kind: "refund" }, /refund_of: is required for a refund/],
    [
      "chargeback without refund_of",
      { kind: "chargeback", refund_of: undefined },
      /refund_of: is required/,
    ],
    [
      "decimals declared by the sender",
      {
        asset: { id: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6 },
      },
      /asset: must be a CAIP-19 asset id string; decimals come from the asset registry/,
    ],
    ["impossible date", { occurred_at: "2027-02-30T10:00:00Z" }, /occurred_at/],
    [
      "reserved correlation key",
      { correlation_keys: { "levyrail.refund_of": "x" } },
      /is reserved/,
    ],
  ];
  it.each(cases)("%s", async (_name, over, reason) => {
    const [r] = await t.ingestAs(orgA, json, batch(sale("bad", over)));
    expect(r?.status).toBe("invalid");
    expect(r?.reasons.join("\n")).toMatch(reason);
    expect(Object.values(await t.counts()).every((n) => n === 0)).toBe(true);
  });

  it("refund of more than the sale minus earlier refunds", async () => {
    const refund = (ref: string, amount: string) =>
      sale(ref, { kind: "refund", refund_of: "order-1", amount });
    const rs = await t.ingestAs(
      orgA,
      json,
      batch(
        sale("order-1", { amount: "10.00" }),
        refund("r-1", "4.00"),
        refund("r-2", "6.000001"),
        refund("r-3", "6.00"),
        refund("r-4", "0.000001"),
      ),
    );
    expect(statuses(rs)).toEqual(["created", "created", "invalid", "created", "invalid"]);
    expect(rs[2]?.reasons[0]).toMatch(
      /refunds would total 10\.000001, more than the sale's 10\.000000 \(already refunded 4\.000000\)/,
    );
    // A refund already stored is observed again without being counted twice.
    expect(
      statuses(
        await t.ingestAs(orgA, json, batch({ ...refund("r-1", "4.0"), correlation_keys: {} })),
      ),
    ).toEqual(["observed"]);
  });

  it("refund pointing at an unknown sale or at a refund", async () => {
    const rs = await t.ingestAs(
      orgA,
      json,
      batch(
        sale("order-1"),
        sale("r-1", { kind: "refund", refund_of: "nope", amount: "0.01" }),
        sale("r-2", { kind: "refund", refund_of: "order-1", amount: "0.01" }),
        sale("r-3", { kind: "chargeback", refund_of: "r-2", amount: "0.01" }),
      ),
    );
    expect(statuses(rs)).toEqual(["created", "invalid", "created", "invalid"]);
    expect(rs[1]?.reasons[0]).toMatch(/no sale "nope"/);
    expect((await t.counts()).raw_events).toBe(2); // invalid events leave no row
  });
});

describe("6. one bad event in a batch", () => {
  it("does not affect the events around it", async () => {
    const rs = await t.ingestAs(
      orgA,
      json,
      batch(sale("a"), sale("b", { amount: 2 }), "not an object", sale("c")),
    );
    expect(statuses(rs)).toEqual(["created", "invalid", "invalid", "created"]);
    expect(rs.map((r) => r.index)).toEqual([0, 1, 2, 3]);
    expect((await t.counts()).transactions).toBe(2);
  });
});

describe("7. buyers", () => {
  it("the same tax id in two transactions is one party", async () => {
    const other = { kind: "business", tax_id: { jurisdiction: "DE", value: "de 123 456 789" } };
    await t.ingestAs(
      orgA,
      json,
      batch(sale("a", { buyer: other, agent: null }), sale("b", { buyer: other, agent: null })),
    );
    const c = await t.counts();
    expect([c.parties, c.party_tax_ids, c.identifiers]).toEqual([1, 1, 0]);
    const txs = await t.db.select().from(transactions);
    expect(new Set(txs.map((x) => x.buyerPartyId)).size).toBe(1);
  });

  it("the same wallet in two transactions is one party, whatever the address casing", async () => {
    const buyer = (address: string) => ({
      kind: "consumer",
      wallet: `eip155:8453:${address}`,
    });
    await t.ingestAs(
      orgA,
      json,
      batch(
        sale("a", { buyer: buyer("0xAbCdEf0000000000000000000000000000000001") }),
        sale("b", { buyer: buyer("0xabcdef0000000000000000000000000000000001") }),
      ),
    );
    const c = await t.counts();
    expect([c.parties, c.identifiers, c.agents]).toEqual([1, 1, 1]);
  });

  it("a tax id seen later is added to the party found by wallet", async () => {
    const wallet = "eip155:8453:0x0000000000000000000000000000000000000001";
    await t.ingestAs(orgA, json, batch(sale("a", { buyer: { kind: "business", wallet } })));
    await t.ingestAs(
      orgA,
      json,
      batch(
        sale("b", {
          buyer: {
            kind: "business",
            wallet,
            tax_id: { jurisdiction: "FR", value: "FR12345678901" },
          },
        }),
      ),
    );
    const c = await t.counts();
    expect([c.parties, c.party_tax_ids, c.identifiers]).toEqual([1, 1, 1]);
  });
});

describe("8. tenant separation (as levyrail_app, row-level security on)", () => {
  it("org A cannot write into org B and does not see org B's buyers", async () => {
    const shared = { kind: "business", tax_id: { jurisdiction: "DE", value: "DE999" } };
    await t.ingestAs(orgB, json, batch(sale("order-1", { buyer: shared, agent: null })));

    // Same external_ref and same tax id in org A: a separate transaction and a separate party.
    const [a] = await t.ingestAs(
      orgA,
      json,
      batch(sale("order-1", { buyer: shared, agent: null })),
    );
    expect(a?.status).toBe("created");
    // A refund in org A cannot point at org B's sale.
    const [r] = await t.ingestAs(
      orgA,
      json,
      batch(sale("r-1", { kind: "refund", refund_of: "order-only-in-b", amount: "0.01" })),
    );
    await t.ingestAs(orgB, json, batch(sale("order-only-in-b")));
    const [r2] = await t.ingestAs(
      orgA,
      json,
      batch(sale("r-1", { kind: "refund", refund_of: "order-only-in-b", amount: "0.01" })),
    );
    expect([r?.status, r2?.status]).toEqual(["invalid", "invalid"]);

    const txs = await t.db.select().from(transactions);
    const ps = await t.db.select().from(parties);
    const partyOrg = new Map(ps.map((p) => [p.id, p.orgId]));
    for (const x of txs) expect(partyOrg.get(x.buyerPartyId ?? "")).toBe(x.orgId);
    expect(ps.filter((p) => p.orgId === orgA)).toHaveLength(1);
    expect(ps.filter((p) => p.orgId === orgB)).toHaveLength(2);
    expect(
      txs
        .filter((x) => x.orgId === orgB)
        .map((x) => x.externalRef)
        .sort(),
    ).toEqual(["order-1", "order-only-in-b"]);
  });

  it("the same payload sent by two orgs is stored for both, not a duplicate", async () => {
    const input = batch(sale("order-1"));
    expect(statuses(await t.ingestAs(orgB, json, input))).toEqual(["created"]);
    const [r] = await t.ingestAs(orgA, json, input);
    expect(r?.status).toBe("created");
    // Identifiers are per org (brief 11): each org links the wallet to its own buyer.
    expect(r?.warnings).toEqual([]);
    const ids = await t.db.select().from(identifiers);
    expect(ids.map((i) => i.orgId).sort()).toEqual([orgA, orgB].sort());
    expect(new Set(ids.map((i) => i.partyId)).size).toBe(2);
  });

  it("an org that is not the caller cannot be written to via orgId mismatch", async () => {
    // withOrg sets app.org_id; inserting rows for another org is refused by row-level security.
    const { withOrg } = await import("@levyrail/db");
    await t.db.execute("set role levyrail_app");
    try {
      const err = await withOrg(t.db, orgA, (tx) =>
        tx.insert(transactions).values({
          orgId: orgB,
          rail: "generic",
          externalRef: "sneaky",
          occurredAt: new Date(),
          amountMinor: 1n,
          assetId: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
          assetRegistryVersion: "2026-11-18.1",
          assetDecimals: 6,
          kind: "sale",
        }),
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(String((err as Error | null)?.cause ?? err)).toMatch(/row-level security/);
    } finally {
      await t.db.execute("reset role");
    }
  });
});

describe("10. large amounts", () => {
  it("1,000 ETH (18 decimals) goes through the whole pipeline without losing a digit", async () => {
    const big = sale("eth-1", {
      amount: "1000.000000000000000001",
      asset: "eip155:8453/slip44:60",
    });
    const refund = sale("eth-r", {
      kind: "refund",
      refund_of: "eth-1",
      amount: "999.999999999999999999",
      asset: "eip155:8453/slip44:60",
    });
    expect(statuses(await t.ingestAs(orgA, json, batch(big, refund)))).toEqual([
      "created",
      "created",
    ]);
    const rows = await t.db.select().from(transactions).orderBy(transactions.externalRef);
    expect(rows.map((r) => r.amountMinor)).toEqual([
      1_000_000_000_000_000_000_001n,
      999_999_999_999_999_999_999n,
    ]);
    const [r] = await t.ingestAs(
      orgA,
      json,
      batch(sale("eth-1", { amount: "1000", asset: "eip155:8453/slip44:60" })),
    );
    expect(r?.conflicts).toEqual([
      { field: "amount", existing: "1000.000000000000000001", received: "1000.000000000000000000" },
    ]);
    const tooMuch = { ...refund, external_ref: "eth-r2", amount: "0.000000000000000003" };
    const [r2] = await t.ingestAs(orgA, json, batch(tooMuch));
    expect(r2?.reasons[0]).toMatch(
      /1000\.000000000000000002, more than the sale's 1000\.000000000000000001/,
    );
    const [raw] = await t.db
      .select()
      .from(rawEvents)
      .where(eq(rawEvents.sourceRef, `${orgA}:eth-1`));
    expect((raw?.payload as { amount: string }).amount).toBe("1000.000000000000000001");
  });
});
