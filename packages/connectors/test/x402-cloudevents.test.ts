import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { findByChainAndAddress } from "@levyrail/assets";
import {
  type LevyrailEvent,
  PAYMENT_SETTLED,
  type PaymentSettledData,
  signWebhook,
  uuidv7,
} from "@levyrail/contracts";
import { observations, transactions } from "@levyrail/db";
import { type X402Event, buildEvent, signDelivery } from "@levyrail/x402-middleware";
import { type X402Delivery, x402Connector } from "../src/index.js";
import { type TestDb, freshDb } from "./helpers.js";

type SettleResultContext = Parameters<typeof buildEvent>[0];

const V1_SECRET = "v1-secret";
const WHSEC = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const NOW = new Date("2027-03-04T10:15:00.000Z");
const connector = x402Connector({ secret: V1_SECRET, webhookSecrets: [WHSEC], now: () => NOW });

interface Fixture {
  paymentPayload: SettleResultContext["paymentPayload"];
  settleResponse: SettleResultContext["result"];
}
const fixture = JSON.parse(
  readFileSync(new URL("fixtures/x402/base-usdc.json", import.meta.url), "utf8"),
) as Fixture;

/** The v1 event the middleware builds for the Base USDC fixture. */
function v1Event(): X402Event {
  const ctx = {
    paymentPayload: fixture.paymentPayload,
    requirements: fixture.paymentPayload.accepted,
    declaredExtensions: {},
    phase: "after-handler",
    result: fixture.settleResponse,
    transportContext: {
      request: {
        adapter: { getHeader: () => undefined, getUrl: () => "" },
        path: "/",
        method: "GET",
      },
    },
  } as unknown as SettleResultContext;
  const e = buildEvent(ctx, "PL", NOW);
  if (e === undefined) throw new Error("no event");
  return e;
}

/** The CloudEvent (`payment.settled`) of the same payment, as the middleware sends it. */
function cloudEvent(
  e: X402Event,
  over: Partial<PaymentSettledData> = {},
): LevyrailEvent<PaymentSettledData> {
  const asset = findByChainAndAddress(e.requirements.network, e.requirements.asset);
  if (asset === undefined) throw new Error("fixture asset not in registry");
  const net = e.settlement.network;
  return {
    specversion: "1.0",
    id: uuidv7(),
    type: PAYMENT_SETTLED,
    source: "urn:levyrail:x402-middleware",
    subject: `${net}:${e.settlement.transaction}`,
    time: e.settled_at,
    datacontenttype: "application/json",
    tenantid: "org_test",
    recordedat: NOW.toISOString(),
    data: {
      protocol: { name: "x402", version: 2, scheme: e.requirements.scheme },
      payment: {
        amount: { value: e.settlement.amount, asset: asset.asset_id, decimals: asset.decimals },
        network: net,
        payer: e.payer === null ? null : `${net}:${e.payer}`,
        payee: `${net}:${e.requirements.pay_to}`,
        transaction_ref: {
          tx_hash: e.settlement.transaction,
          log_index: null,
          finality_state: "confirmed",
        },
      },
      quote_id: "qt_0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b",
      option_index: 0,
      tax_profile_applied: false,
      quote_outcome: "bound",
      commercial_context: { resource: e.requirements.resource },
      evidence: e.evidence,
      evidence_refs: [],
      ...over,
    },
  };
}

function signCe(ce: unknown, at: Date = NOW, secret = WHSEC): X402Delivery {
  const body = JSON.stringify(ce);
  const id = (ce as { id: string }).id;
  return {
    body,
    headers: signWebhook({
      id,
      timestamp: Math.floor(at.getTime() / 1000),
      payload: body,
      secrets: [secret],
    }),
  };
}

let t: TestDb;
let org: string;
beforeEach(async () => {
  t = await freshDb();
  org = await t.createOrg("Seller");
});

describe("PR D: CloudEvents payment.settled", () => {
  it("the same payment via v1 and via CloudEvents is one transaction, never a conflict", async () => {
    const e = v1Event();
    const [first] = await t.ingestAs(
      org,
      connector,
      signDelivery(V1_SECRET, JSON.stringify(e), NOW),
    );
    expect(first?.status).toBe("created");
    const ce = cloudEvent(e);
    const [second] = await t.ingestAs(org, connector, signCe(ce));
    // A different delivery format is a second sighting of the same payment.
    expect(second?.status).toBe("observed");
    expect(second?.transactionId).toBe(first?.transactionId);
    // The very same CloudEvent sent again is a duplicate.
    const [third] = await t.ingestAs(org, connector, signCe(ce, new Date(NOW.getTime() + 60_000)));
    expect(third?.status).toBe("duplicate");
    expect(await t.db.select().from(transactions)).toHaveLength(1);
  });

  it("keeps quote_id, option_index and quote_outcome in the correlation keys", async () => {
    const [r] = await t.ingestAs(org, connector, signCe(cloudEvent(v1Event())));
    expect(r?.status).toBe("created");
    const [obs] = await t.db.select().from(observations);
    expect(obs?.correlationKeys).toMatchObject({
      quote_id: "qt_0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b",
      option_index: "0",
      quote_outcome: "bound",
      network: "eip155:8453",
    });
    const [tx] = await t.db.select().from(transactions);
    expect(tx?.amountMinor).toBe(10_000n);
  });

  it("a gross_fallback payment is stored with a needs-review warning", async () => {
    const [r] = await t.ingestAs(
      org,
      connector,
      signCe(
        cloudEvent(v1Event(), {
          quote_outcome: "gross_fallback",
          quote_id: null,
          option_index: null,
        }),
      ),
    );
    expect(r?.status).toBe("created");
    expect(r?.warnings.join("\n")).toMatch(/gross_fallback.*needs review/);
  });

  it.each([
    [
      "a wrong secret",
      () => signCe(cloudEvent(v1Event()), NOW, `whsec_${Buffer.alloc(32, 8).toString("base64")}`),
      /no_matching_signature/,
    ],
    [
      "a timestamp 6 minutes old",
      () => signCe(cloudEvent(v1Event()), new Date(NOW.getTime() - 360_000)),
      /timestamp_out_of_tolerance/,
    ],
    [
      "a changed body",
      () => {
        const d = signCe(cloudEvent(v1Event()));
        return { ...d, body: d.body.replace("10000", "10001") };
      },
      /no_matching_signature/,
    ],
  ])("rejects the whole delivery with %s", async (_n, make, reason) => {
    await expect(t.ingestAs(org, connector, make())).rejects.toThrow(reason);
    expect((await t.counts()).raw_events).toBe(0);
  });

  it("an asset outside the registry or with wrong decimals is invalid", async () => {
    const ce = cloudEvent(v1Event());
    const bad = {
      ...ce,
      data: {
        ...ce.data,
        payment: { ...ce.data.payment, amount: { ...ce.data.payment.amount, decimals: 18 } },
      },
    };
    const [r] = await t.ingestAs(org, connector, signCe(bad));
    expect(r?.status).toBe("invalid");
    expect(r?.reasons.join("\n")).toMatch(/decimals/);
  });
});
