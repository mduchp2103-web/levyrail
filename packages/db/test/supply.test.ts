// Supply / Allocation / Settlement / Payout tables (brief 11, PR C). PGlite runs as owner.
import type { PGlite } from "@electric-sql/pglite";
import fc from "fast-check";
import { beforeEach, describe, expect, it } from "vitest";
import { type Db, allocations, payoutItems, payouts, settlements } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { first, freshPglite } from "./pglite.js";
import {
  EUR,
  SUPPLY_TABLES,
  USDC,
  allocationRow,
  payment,
  seedSupplyGraph,
  settlementRow,
  supply,
} from "./supply-fixtures.js";

let client: PGlite;
let db: Db;
let org: string;

beforeEach(async () => {
  ({ client, db } = await freshPglite());
  org = await createOrg(db, "A");
});

/** The Postgres message of a failed Drizzle query (it sits in the cause chain). */
async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const out: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) out.push(e.message);
    return out.join(" <- ");
  }
  return "succeeded";
}

describe("append-only (as owner)", () => {
  it.each(SUPPLY_TABLES)("%s rejects UPDATE, DELETE and TRUNCATE", async (table) => {
    await seedSupplyGraph(db, org, "a");
    const r = await client.query<{ n: number }>(`select count(*)::int as n from ${table}`);
    expect(r.rows[0]?.n).toBeGreaterThan(0);
    for (const stmt of [
      `update ${table} set id = id`,
      `delete from ${table}`,
      `truncate ${table} cascade`,
    ])
      await expect(client.query(stmt)).rejects.toThrow(/append-only/);
  });
});

describe("allocations", () => {
  it("one payment over several supplies, one supply over several payments, partial refund", async () => {
    const p1 = await payment(db, org, "p1", 1000n);
    const p2 = await payment(db, org, "p2", 500n);
    const s1 = await supply(db, org, "s1", 700n);
    const s2 = await supply(db, org, "s2", 800n);
    await db.insert(allocations).values(allocationRow(org, p1, s1, 700n));
    await db.insert(allocations).values(allocationRow(org, p1, s2, 300n));
    await db.insert(allocations).values(allocationRow(org, p2, s2, 500n));
    const refund = await payment(db, org, "r1", 200n, { kind: "refund" });
    await db.insert(allocations).values(allocationRow(org, refund, s1, 200n, { kind: "refund" }));
    const rows = await db.select().from(allocations);
    expect(rows).toHaveLength(4);
  });

  it("never allocates more than the payment", async () => {
    const p = await payment(db, org, "p", 1000n);
    const s1 = await supply(db, org, "s1", 1000n);
    const s2 = await supply(db, org, "s2", 1000n);
    await db.insert(allocations).values(allocationRow(org, p, s1, 600n));
    expect(await failure(db.insert(allocations).values(allocationRow(org, p, s2, 401n)))).toMatch(
      /would be allocated 1001, more than its amount 1000 \(already allocated 600\)/,
    );
    await db.insert(allocations).values(allocationRow(org, p, s2, 400n));
  });

  it("a reversal frees the amount; it must reverse an allocation of the same payment and supply", async () => {
    const p = await payment(db, org, "p", 1000n);
    const s1 = await supply(db, org, "s1", 1000n);
    const s2 = await supply(db, org, "s2", 1000n);
    const a = first(
      await db
        .insert(allocations)
        .values(allocationRow(org, p, s1, 1000n))
        .returning(),
    );
    expect(
      await failure(
        db
          .insert(allocations)
          .values(allocationRow(org, p, s2, 1n, { kind: "reversal", reversesAllocationId: a.id })),
      ),
    ).toMatch(/same payment and supply/);
    expect(
      await failure(
        db
          .insert(allocations)
          .values(
            allocationRow(org, p, s1, 1001n, { kind: "reversal", reversesAllocationId: a.id }),
          ),
      ),
    ).toMatch(/exceeds the allocation/);
    await db
      .insert(allocations)
      .values(allocationRow(org, p, s1, 1000n, { kind: "reversal", reversesAllocationId: a.id }));
    await db.insert(allocations).values(allocationRow(org, p, s2, 1000n));
  });

  it("the allocation is in the payment asset; another price asset needs an exchange rate", async () => {
    const p = await payment(db, org, "p", 2_000_000n, { assetId: USDC, decimals: 6 });
    const s = await supply(db, org, "s", 185n); // priced in EUR
    expect(await failure(db.insert(allocations).values(allocationRow(org, p, s, 1n)))).toMatch(
      /must be the payment asset/,
    );
    const usdc = { assetId: USDC, assetDecimals: 6 };
    expect(
      await failure(db.insert(allocations).values(allocationRow(org, p, s, 2_000_000n, usdc))),
    ).toMatch(/fx_rate_num\/den, fx_source and fx_ref are required/);
    await db.insert(allocations).values(
      allocationRow(org, p, s, 2_000_000n, {
        ...usdc,
        fxRateNum: 925n,
        fxRateDen: 1000n,
        fxSource: "ecb",
        fxRef: "2027-03-03",
      }),
    );
    const same = await supply(db, org, "s-usdc", 1n, USDC, 6);
    const p2 = await payment(db, org, "p2", 1n, { assetId: USDC, decimals: 6 });
    expect(
      await failure(
        db.insert(allocations).values(
          allocationRow(org, p2, same, 1n, {
            ...usdc,
            fxRateNum: 1n,
            fxRateDen: 1n,
            fxSource: "x",
            fxRef: "x",
          }),
        ),
      ),
    ).toMatch(/no exchange rate when the supply is priced in the payment asset/);
  });

  it("the kind fits the payment: sale → payment, refund → refund", async () => {
    const p = await payment(db, org, "p", 100n);
    const s = await supply(db, org, "s", 100n);
    expect(
      await failure(
        db.insert(allocations).values(allocationRow(org, p, s, 1n, { kind: "refund" })),
      ),
    ).toMatch(/kind refund does not fit a sale transaction/);
  });

  it("a supply of org A cannot be allocated to a payment of org B", async () => {
    const orgB = await createOrg(db, "B");
    const pB = await payment(db, orgB, "pB", 100n);
    const sA = await supply(db, org, "sA", 100n);
    expect(await failure(db.insert(allocations).values(allocationRow(orgB, pB, sA, 100n)))).toMatch(
      /cross-tenant reference: supply_id/,
    );
    expect(await failure(db.insert(allocations).values(allocationRow(org, pB, sA, 100n)))).toMatch(
      /cross-tenant reference: transaction_id/,
    );
  });

  it("property: random allocations and reversals never exceed the payment", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 1n, max: 10_000n }),
        fc.array(fc.tuple(fc.nat(4), fc.bigInt({ min: 1n, max: 5_000n }), fc.boolean()), {
          maxLength: 12,
        }),
        async (amount, steps) => {
          const fresh = await freshPglite();
          const o = await createOrg(fresh.db, "P");
          const p = await payment(fresh.db, o, "p", amount);
          const sups = await Promise.all(
            [0, 1, 2, 3, 4].map((i) => supply(fresh.db, o, `s${String(i)}`, 1n)),
          );
          for (const [i, amt, reverse] of steps) {
            const s = sups[i] ?? "";
            const existing = (await fresh.db.select().from(allocations)).find(
              (a) => a.supplyId === s && a.kind === "payment",
            );
            const reversed = (await fresh.db.select().from(allocations)).some(
              (a) => a.reversesAllocationId === existing?.id,
            );
            const row =
              reverse && existing !== undefined && !reversed
                ? allocationRow(o, p, s, amt, {
                    kind: "reversal",
                    reversesAllocationId: existing.id,
                  })
                : allocationRow(o, p, s, amt);
            await failure(fresh.db.insert(allocations).values(row));
          }
          const rows = await fresh.db.select().from(allocations);
          const net = rows.reduce(
            (t, a) => t + (a.kind === "reversal" ? -a.amountMinor : a.amountMinor),
            0n,
          );
          expect(net).toBeGreaterThanOrEqual(0n);
          expect(net).toBeLessThanOrEqual(amount);
          await fresh.client.close();
        },
      ),
      { numRuns: 15 },
    );
  });
});

describe("settlements and payouts", () => {
  it("net must equal gross − fee", async () => {
    const p = await payment(db, org, "p", 1000n);
    expect(
      await failure(db.insert(settlements).values(settlementRow(org, p, { netMinor: 971n }))),
    ).toMatch(/settlements_net_is_gross_minus_fee/);
  });

  it("reversed must reference a confirmed settlement of the same payment", async () => {
    const p = await payment(db, org, "p", 1000n);
    const reversed = { kind: "reversed", finality: "reported", source: "facilitator" } as const;
    // No reference at all: the trigger refuses before the CHECK constraint is reached.
    expect(await failure(db.insert(settlements).values(settlementRow(org, p, reversed)))).toMatch(
      /reversed must reference a confirmed settlement/,
    );
    const c = first(await db.insert(settlements).values(settlementRow(org, p)).returning());
    const p2 = await payment(db, org, "p2", 1000n);
    expect(
      await failure(
        db
          .insert(settlements)
          .values(settlementRow(org, p2, { ...reversed, reversesSettlementId: c.id })),
      ),
    ).toMatch(/reversed must reference a confirmed settlement of the same payment/);
    await db
      .insert(settlements)
      .values(settlementRow(org, p, { ...reversed, reversesSettlementId: c.id }));
  });

  it("a settlement belongs to at most one payout that has not failed", async () => {
    const p = await payment(db, org, "p", 1000n);
    const st = first(await db.insert(settlements).values(settlementRow(org, p)).returning());
    const po = (ref: string) =>
      db
        .insert(payouts)
        .values({
          orgId: org,
          provider: "stripe",
          payoutRef: ref,
          kind: "initiated",
          amountMinor: 970n,
          feeMinor: 0n,
          assetId: EUR,
          assetDecimals: 2,
        })
        .returning();
    const [a, b] = [first(await po("po-1")), first(await po("po-2"))];
    await db.insert(payoutItems).values({ orgId: org, payoutId: a.id, settlementId: st.id });
    expect(
      await failure(
        db.insert(payoutItems).values({ orgId: org, payoutId: b.id, settlementId: st.id }),
      ),
    ).toMatch(/already belongs to payout stripe\/po-1, which has not failed/);
  });

  it("failed → retried: the settlement goes into a new payout; the old item stays", async () => {
    const p = await payment(db, org, "p", 1000n);
    const st = first(await db.insert(settlements).values(settlementRow(org, p)).returning());
    const row = (ref: string, kind: string) => ({
      orgId: org,
      provider: "stripe",
      payoutRef: ref,
      kind,
      amountMinor: 970n,
      feeMinor: 0n,
      assetId: EUR,
      assetDecimals: 2,
    });
    const first1 = first(await db.insert(payouts).values(row("po-1", "initiated")).returning());
    await db.insert(payoutItems).values({ orgId: org, payoutId: first1.id, settlementId: st.id });
    const retry = first(await db.insert(payouts).values(row("po-2", "initiated")).returning());
    const addToRetry = () =>
      db.insert(payoutItems).values({ orgId: org, payoutId: retry.id, settlementId: st.id });
    // po-1 is still in flight: the retry may not take the settlement yet.
    expect(await failure(addToRetry())).toMatch(/has not failed/);
    // The bank returns po-1.
    await db.insert(payouts).values(row("po-1", "failed"));
    // Nothing more may be added to the failed payout.
    const st2 = first(
      await db
        .insert(settlements)
        .values(settlementRow(org, p, { settlementRef: "st-2" }))
        .returning(),
    );
    expect(
      await failure(
        db.insert(payoutItems).values({ orgId: org, payoutId: first1.id, settlementId: st2.id }),
      ),
    ).toMatch(/payout stripe\/po-1 has failed/);
    // Now the settlement goes into the retry, and only once.
    expect(await failure(addToRetry())).toBe("succeeded");
    await db.insert(payouts).values(row("po-2", "paid"));
    const po3 = first(await db.insert(payouts).values(row("po-3", "initiated")).returning());
    expect(
      await failure(
        db.insert(payoutItems).values({ orgId: org, payoutId: po3.id, settlementId: st.id }),
      ),
    ).toMatch(/already belongs to payout stripe\/po-2, which has not failed/);
    // History: both items remain.
    const items = (await db.select().from(payoutItems)).filter((i) => i.settlementId === st.id);
    expect(items.map((i) => i.payoutId).sort()).toEqual([first1.id, retry.id].sort());
  });
});
