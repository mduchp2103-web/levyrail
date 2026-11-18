import {
  type Db,
  allocations,
  payoutItems,
  payouts,
  settlements,
  supplies,
  supplyEvents,
  transactions,
} from "../src/index.js";
import { first } from "./pglite.js";

export const SUPPLY_TABLES = [
  "supplies",
  "supply_events",
  "allocations",
  "settlements",
  "payouts",
  "payout_items",
] as const;

export const EUR = "swift:0/iso4217:EUR";
export const USDC = "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const V = "2026-11-18.1";

export async function payment(
  db: Db,
  orgId: string,
  ref: string,
  amountMinor: bigint,
  opts: { assetId?: string; decimals?: number; kind?: "sale" | "refund" | "chargeback" } = {},
): Promise<string> {
  return first(
    await db
      .insert(transactions)
      .values({
        orgId,
        rail: "generic",
        externalRef: ref,
        occurredAt: new Date("2027-03-04T10:00:00Z"),
        amountMinor,
        assetId: opts.assetId ?? EUR,
        assetRegistryVersion: V,
        assetDecimals: opts.decimals ?? 2,
        kind: opts.kind ?? "sale",
      })
      .returning(),
  ).id;
}

export async function supply(
  db: Db,
  orgId: string,
  ref: string,
  priceMinor: bigint,
  priceAssetId = EUR,
  priceAssetDecimals = 2,
): Promise<string> {
  return first(
    await db
      .insert(supplies)
      .values({
        orgId,
        externalRef: ref,
        suppliedAt: new Date("2027-03-04T10:00:00Z"),
        supplyType: "electronic_service",
        priceMinor,
        priceAssetId,
        priceAssetDecimals,
        priceIncludesTax: true,
        source: "test",
      })
      .returning(),
  ).id;
}

export const allocationRow = (
  orgId: string,
  transactionId: string,
  supplyId: string,
  amountMinor: bigint,
  over: Partial<typeof allocations.$inferInsert> = {},
): typeof allocations.$inferInsert => ({
  orgId,
  transactionId,
  supplyId,
  amountMinor,
  assetId: EUR,
  assetDecimals: 2,
  kind: "payment",
  ...over,
});

export const settlementRow = (
  orgId: string,
  transactionId: string,
  over: Partial<typeof settlements.$inferInsert> = {},
): typeof settlements.$inferInsert => ({
  orgId,
  transactionId,
  rail: "generic",
  network: null,
  settlementRef: "st-1",
  kind: "confirmed",
  grossMinor: 1000n,
  feeMinor: 30n,
  netMinor: 970n,
  assetId: EUR,
  assetDecimals: 2,
  settledAt: new Date("2027-03-05T10:00:00Z"),
  finality: "confirmed",
  source: "psp",
  ...over,
});

/** One row in each supply-side table for `orgId`. */
export async function seedSupplyGraph(db: Db, orgId: string, tag: string): Promise<void> {
  const tx = await payment(db, orgId, `pay-${tag}`, 1000n);
  const s = await supply(db, orgId, `sup-${tag}`, 1000n);
  await db
    .insert(supplyEvents)
    .values({ orgId, supplyId: s, kind: "fulfilled", occurredAt: new Date() });
  await db.insert(allocations).values(allocationRow(orgId, tx, s, 1000n));
  const st = first(
    await db
      .insert(settlements)
      .values(settlementRow(orgId, tx, { settlementRef: `st-${tag}` }))
      .returning(),
  );
  const po = first(
    await db
      .insert(payouts)
      .values({
        orgId,
        provider: "stripe",
        payoutRef: `po-${tag}`,
        kind: "initiated",
        amountMinor: 970n,
        feeMinor: 0n,
        assetId: EUR,
        assetDecimals: 2,
      })
      .returning(),
  );
  await db.insert(payoutItems).values({ orgId, payoutId: po.id, settlementId: st.id });
}
