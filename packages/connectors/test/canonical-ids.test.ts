// Brief 11 (B): canonical asset and wallet identifiers in the connectors.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { identifiers, settlements, transactions } from "@levyrail/db";
import { type X402Event, buildEvent, signDelivery } from "@levyrail/x402-middleware";
import {
  type X402Delivery,
  V1_REJECTED,
  genericJsonConnector as json,
  x402Connector,
} from "../src/index.js";
import { type TestDb, batch, freshDb, sale } from "./helpers.js";

type Ctx = Parameters<typeof buildEvent>[0];
const SECRET = "whsec_test";
const NOW = new Date("2027-03-04T10:15:00.000Z");
const x402 = x402Connector({ secret: SECRET, now: () => NOW });
const USDC_BASE = "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const EURC_BASE = "eip155:8453/erc20:0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42";

interface Fixture {
  paymentPayload: Ctx["paymentPayload"];
  settleResponse: Ctx["result"];
}
const baseUsdc = (): Fixture =>
  JSON.parse(
    readFileSync(new URL("fixtures/x402/base-usdc.json", import.meta.url), "utf8"),
  ) as Fixture;

function x402Delivery(
  f: Fixture,
  accepted: Partial<Fixture["paymentPayload"]["accepted"]> = {},
): X402Delivery {
  const acc = {
    ...f.paymentPayload.accepted,
    ...accepted,
  } as Fixture["paymentPayload"]["accepted"];
  const ctx = {
    paymentPayload: { ...f.paymentPayload, accepted: acc },
    requirements: acc,
    declaredExtensions: {},
    phase: "after-handler",
    result: { ...f.settleResponse, network: acc.network },
    transportContext: {
      request: {
        adapter: { getHeader: () => undefined, getUrl: () => "" },
        path: "/",
        method: "GET",
      },
    },
  } as unknown as Ctx;
  const e: X402Event | undefined = buildEvent(ctx, null, NOW);
  if (e === undefined) throw new Error("no event");
  return signDelivery(SECRET, JSON.stringify(e), NOW);
}

let t: TestDb;
let orgA: string;
let orgB: string;
beforeEach(async () => {
  t = await freshDb();
  orgA = await t.createOrg("A");
  orgB = await t.createOrg("B");
});

describe("x402: assets from the registry, wallets as CAIP-10", () => {
  it("USDC on Base gets its CAIP-19 id whatever the casing of the token address", async () => {
    const f = baseUsdc();
    const upper = f.paymentPayload.accepted.asset.toUpperCase().replace("0X", "0x");
    const [r] = await t.ingestAs(orgA, x402, x402Delivery(f, { asset: upper }));
    expect(r?.status).toBe("created");
    const [tx] = await t.db.select().from(transactions);
    expect(tx?.assetId).toBe(USDC_BASE);
    expect(tx?.assetDecimals).toBe(6);
  });

  it("a testnet token is invalid", async () => {
    const [r] = await t.ingestAs(
      orgA,
      x402,
      x402Delivery(baseUsdc(), {
        network: "eip155:84532",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      }),
    );
    expect(r?.status).toBe("invalid");
    expect(r?.reasons.join("\n")).toMatch(/testnet token/);
  });

  it("one wallet paying two sellers: each seller links it to its own buyer", async () => {
    const d = x402Delivery(baseUsdc());
    const [a] = await t.ingestAs(orgA, x402, d);
    const [b] = await t.ingestAs(orgB, x402, d);
    expect([a?.status, b?.status]).toEqual(["created", "created"]);
    expect([a?.warnings, b?.warnings]).toEqual([[], []]);
    const ids = await t.db.select().from(identifiers);
    expect(ids.map((i) => i.orgId).sort()).toEqual([orgA, orgB].sort());
    expect(new Set(ids.map((i) => i.value)).size).toBe(1);
  });
});

describe("generic v2", () => {
  it("a valid transaction is created with the registry version", async () => {
    const [r] = await t.ingestAs(orgA, json, batch(sale("a")));
    expect(r?.status).toBe("created");
    const [tx] = await t.db.select().from(transactions);
    expect(tx).toMatchObject({
      assetId: USDC_BASE,
      assetDecimals: 6,
      assetRegistryVersion: "2026-11-18.1",
    });
  });

  it("a levyrail.generic.v1 payload is invalid with the reason", async () => {
    const v1 = {
      schema: "levyrail.generic.v1",
      transactions: [{ ...sale("a"), asset: { code: "USDC", decimals: 6 } }],
    };
    const [r] = await t.ingestAs(orgA, json, v1);
    expect(r).toMatchObject({ status: "invalid", reasons: [V1_REJECTED] });
    expect(V1_REJECTED).toMatch(/use levyrail\.generic\.v2/);
    expect((await t.counts()).transactions).toBe(0);
  });

  it("too many decimals are refused, never rounded", async () => {
    const [r] = await t.ingestAs(
      orgA,
      json,
      batch(sale("a", { asset: "swift:0/iso4217:JPY", amount: "100.5" })),
    );
    expect(r?.reasons).toEqual(["amount: has more decimals than JPY allows (0); not rounded"]);
  });

  it("a refund in another asset than the sale is invalid", async () => {
    await t.ingestAs(orgA, json, batch(sale("s1")));
    const [r] = await t.ingestAs(
      orgA,
      json,
      batch(sale("r1", { kind: "refund", refund_of: "s1", asset: EURC_BASE, amount: "0.01" })),
    );
    expect(r?.status).toBe("invalid");
    expect(r?.reasons).toEqual([`asset: must match the sale (${USDC_BASE})`]);
  });
});

describe("x402 ingest records the facilitator's settlement", () => {
  it("one settlement per new payment; a resend adds none", async () => {
    const d = x402Delivery(baseUsdc());
    expect((await t.ingestAs(orgA, x402, d))[0]?.status).toBe("created");
    expect((await t.ingestAs(orgA, x402, d))[0]?.status).toBe("duplicate");
    const rows = await t.db.select().from(settlements);
    const [tx] = await t.db.select().from(transactions);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      orgId: orgA,
      transactionId: tx?.id,
      rail: "x402",
      network: "eip155:8453",
      kind: "confirmed",
      grossMinor: tx?.amountMinor,
      feeMinor: 0n,
      netMinor: tx?.amountMinor,
      assetId: USDC_BASE,
      finality: "reported",
      source: "facilitator",
    });
  });

  it("generic payments get no settlement from ingest", async () => {
    await t.ingestAs(orgA, json, batch(sale("a")));
    expect(await t.db.select().from(settlements)).toEqual([]);
  });
});
