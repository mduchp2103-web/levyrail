// Write functions for supplies, allocations, settlements and payouts: idempotent by natural key.
import { beforeEach, describe, expect, it } from "vitest";
import {
  type Db,
  addPayoutItems,
  allocate,
  recordPayout,
  recordSettlement,
  recordSupply,
  recordSupplyEvent,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { freshPglite } from "./pglite.js";
import { EUR, allocationRow, payment, settlementRow } from "./supply-fixtures.js";

let db: Db;
let org: string;
beforeEach(async () => {
  ({ db } = await freshPglite());
  org = await createOrg(db, "A");
});

const supplyInput = (over: Record<string, unknown> = {}) => ({
  orgId: org,
  externalRef: "call-1",
  suppliedAt: new Date("2027-03-04T10:00:00Z"),
  supplyType: "electronic_service",
  priceMinor: 1000n,
  priceAssetId: EUR,
  priceAssetDecimals: 2,
  priceIncludesTax: true,
  source: "api",
  ...over,
});

describe("idempotent writes", () => {
  it("recordSupply: created, then duplicate, then conflict with the differing field", async () => {
    const a = await recordSupply(db, supplyInput());
    expect(a.status).toBe("created");
    const b = await recordSupply(db, supplyInput());
    expect(b).toMatchObject({ status: "duplicate", row: { id: a.row.id } });
    const c = await recordSupply(db, supplyInput({ priceMinor: 1001n }));
    expect(c).toMatchObject({
      status: "conflict",
      conflicts: [{ field: "priceMinor", existing: "1000", received: "1001" }],
    });
  });

  it("recordSupplyEvent", async () => {
    const s = await recordSupply(db, supplyInput());
    const e = {
      orgId: org,
      supplyId: s.row.id,
      kind: "fulfilled",
      occurredAt: new Date("2027-03-04T10:00:01Z"),
      data: { ms: 120 },
    };
    expect((await recordSupplyEvent(db, e)).status).toBe("created");
    expect((await recordSupplyEvent(db, e)).status).toBe("duplicate");
    expect((await recordSupplyEvent(db, { ...e, data: { ms: 121 } })).status).toBe("conflict");
  });

  it("allocate: a repeat is a duplicate, not a second allocation", async () => {
    const p = await payment(db, org, "p", 1000n);
    const s = await recordSupply(db, supplyInput());
    const row = allocationRow(org, p, s.row.id, 1000n);
    expect((await allocate(db, row)).status).toBe("created");
    expect((await allocate(db, row)).status).toBe("duplicate");
    expect(await allocate(db, { ...row, amountMinor: 900n })).toMatchObject({
      status: "conflict",
      conflicts: [{ field: "amountMinor" }],
    });
    const rev = {
      ...row,
      kind: "reversal",
      reversesAllocationId: (await allocate(db, row)).row.id,
      amountMinor: 1000n,
    };
    expect((await allocate(db, rev)).status).toBe("created");
    expect((await allocate(db, rev)).status).toBe("duplicate");
  });

  it("allocate still refuses what the database refuses", async () => {
    const p = await payment(db, org, "p", 100n);
    const s = await recordSupply(db, supplyInput());
    await expect(allocate(db, allocationRow(org, p, s.row.id, 101n))).rejects.toThrow();
  });

  it("recordSettlement and recordPayout", async () => {
    const p = await payment(db, org, "p", 1000n);
    const st = settlementRow(org, p);
    expect((await recordSettlement(db, st)).status).toBe("created");
    expect((await recordSettlement(db, st)).status).toBe("duplicate");
    expect((await recordSettlement(db, { ...st, feeMinor: 31n, netMinor: 969n })).status).toBe(
      "conflict",
    );
    // Another finality is another recorded state, not a conflict.
    expect((await recordSettlement(db, { ...st, finality: "finalized" })).status).toBe("created");

    const po = {
      orgId: org,
      provider: "stripe",
      payoutRef: "po_1",
      kind: "initiated",
      amountMinor: 970n,
      feeMinor: 0n,
      assetId: EUR,
      assetDecimals: 2,
    };
    expect((await recordPayout(db, po)).status).toBe("created");
    expect((await recordPayout(db, po)).status).toBe("duplicate");
    expect((await recordPayout(db, { ...po, amountMinor: 1n })).status).toBe("conflict");
  });

  it("addPayoutItems: a settlement in another payout is a conflict", async () => {
    const p = await payment(db, org, "p", 1000n);
    const st = (await recordSettlement(db, settlementRow(org, p))).row;
    const mk = async (ref: string) =>
      (
        await recordPayout(db, {
          orgId: org,
          provider: "stripe",
          payoutRef: ref,
          kind: "initiated",
          amountMinor: 970n,
          feeMinor: 0n,
          assetId: EUR,
          assetDecimals: 2,
        })
      ).row.id;
    const [a, b] = [await mk("po_a"), await mk("po_b")];
    expect((await addPayoutItems(db, org, a, [st.id])).map((r) => r.status)).toEqual(["created"]);
    expect((await addPayoutItems(db, org, a, [st.id])).map((r) => r.status)).toEqual(["duplicate"]);
    expect((await addPayoutItems(db, org, b, [st.id])).map((r) => r.status)).toEqual(["conflict"]);
  });

  it("addPayoutItems: after the payout failed, the settlement goes into the retry", async () => {
    const p = await payment(db, org, "p", 1000n);
    const st = (await recordSettlement(db, settlementRow(org, p))).row;
    const po = (ref: string, kind: string) =>
      recordPayout(db, {
        orgId: org,
        provider: "stripe",
        payoutRef: ref,
        kind,
        amountMinor: 970n,
        feeMinor: 0n,
        assetId: EUR,
        assetDecimals: 2,
      });
    const a = (await po("po_a", "initiated")).row.id;
    const b = (await po("po_b", "initiated")).row.id;
    expect((await addPayoutItems(db, org, a, [st.id]))[0]?.status).toBe("created");
    expect((await addPayoutItems(db, org, b, [st.id]))[0]?.status).toBe("conflict");
    await po("po_a", "failed");
    expect((await addPayoutItems(db, org, b, [st.id]))[0]?.status).toBe("created");
    expect((await addPayoutItems(db, org, b, [st.id]))[0]?.status).toBe("duplicate");
  });
});
