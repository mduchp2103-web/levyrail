import { type Rational, rational } from "@levyrail/money";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type CounterEntryInput,
  type Db,
  computeObligationSnapshot,
  obligationSnapshots,
  obligationStatus,
  outboxEvents,
  recordCounterEntry,
  registerWebhookEndpoint,
} from "../src/index.js";
import { kekFromBytes } from "../src/index.js";
import { randomBytes } from "node:crypto";
import { createOrg } from "./fixtures.js";
import { freshPglite } from "./pglite.js";

const C = "eu_59c_b2c_cross_border";
const TH = { amount: rational(10_000n), ruleId: "EU.VAT.59c.threshold" };
const day = (s: string) => new Date(`${s}T12:00:00Z`);
let db: Db;
let org = "";

beforeEach(async () => {
  ({ db } = await freshPglite());
  org = await createOrg(db, "A");
});

const entry = (
  id: string,
  amount: Rational,
  at: string,
  over: Partial<CounterEntryInput> = {},
): CounterEntryInput => ({
  orgId: org,
  counter: C,
  periodYear: Number(at.slice(0, 4)),
  amountEur: amount,
  sourceKind: "transaction",
  sourceId: id,
  entryKind: "add",
  effectiveAt: day(at),
  recordedAt: day(at),
  ...over,
});

const snap = async (asOf: string, knownAt = "2099-01-01") => {
  const r = await computeObligationSnapshot(db, org, C, day(asOf), day(knownAt), TH);
  return r.status;
};

describe("status thresholds (exact fractions)", () => {
  it.each([
    ["79.99 %", rational(799_900n, 100n), "below"],
    ["80 %", rational(8_000n), "approaching"],
    ["100 %", rational(10_000n), "approaching"],
    ["just above 100 %", rational(1_000_001n, 100n), "exceeded"],
  ] as const)("%s of the threshold this year is %s", (_n, v, expected) => {
    expect(obligationStatus(v, rational(0n), TH.amount)).toBe(expected);
  });
  it("above the threshold last year is exceeded this year too", () => {
    expect(obligationStatus(rational(0n), rational(10_001n), TH.amount)).toBe("exceeded");
  });
});

describe("counters", () => {
  it("adds up within a year and keeps years apart", async () => {
    await recordCounterEntry(db, entry("t1", rational(3_000n), "2026-03-01"));
    await recordCounterEntry(db, entry("t2", rational(5_000n), "2026-09-01"));
    await recordCounterEntry(db, entry("t3", rational(11_000n), "2025-12-31"));
    expect(await snap("2026-12-31")).toBe("exceeded"); // last year above
    const [last] = await db.select().from(obligationSnapshots);
    expect(last).toMatchObject({
      currentYearTotalNum: 8_000n,
      currentYearTotalDen: 1n,
      previousYearTotalNum: 11_000n,
    });
    await snap("2026-06-30"); // only t1 is effective by then
    const all = await db.select().from(obligationSnapshots);
    expect(all.at(-1)?.currentYearTotalNum).toBe(3_000n);
  });

  it("a refund (reverse) takes the amount back", async () => {
    const add = await recordCounterEntry(db, entry("t1", rational(9_000n), "2026-03-01"));
    expect(await snap("2026-04-01")).toBe("approaching");
    await recordCounterEntry(
      db,
      entry("refund-1", rational(2_000n), "2026-04-02", {
        entryKind: "reverse",
        reversesEntryId: add.id,
      }),
    );
    expect(await snap("2026-04-03")).toBe("below");
  });

  it("an entry that arrives late does not change what was known earlier", async () => {
    await recordCounterEntry(db, entry("t1", rational(1_000n), "2026-03-01"));
    // Effective in March but only recorded in November:
    await recordCounterEntry(
      db,
      entry("t2", rational(20_000n), "2026-03-15", { recordedAt: day("2026-11-01") }),
    );
    expect(await snap("2026-06-30", "2026-06-30")).toBe("below");
    expect(await snap("2026-06-30", "2026-11-02")).toBe("exceeded");
    expect(await snap("2026-06-30", "2026-06-30")).toBe("below");
  });

  it("recording the same source again does not add twice", async () => {
    const e = entry("t1", rational(6_000n), "2026-03-01");
    expect((await recordCounterEntry(db, e)).status).toBe("recorded");
    expect((await recordCounterEntry(db, e)).status).toBe("duplicate");
    await snap("2026-04-01");
    const [r] = await db.select().from(obligationSnapshots);
    expect(r?.currentYearTotalNum).toBe(6_000n);
  });

  it("rejects bad counter names, negative amounts and a reversal of another counter", async () => {
    await expect(
      recordCounterEntry(db, entry("x", rational(1n), "2026-03-01", { counter: "Bad Name" })),
    ).rejects.toThrow();
    await expect(recordCounterEntry(db, entry("x", rational(-1n), "2026-03-01"))).rejects.toThrow();
    const add = await recordCounterEntry(db, entry("t1", rational(10n), "2026-03-01"));
    await expect(
      recordCounterEntry(
        db,
        entry("r1", rational(5n), "2026-03-02", {
          counter: "other_counter",
          entryKind: "reverse",
          reversesEntryId: add.id,
        }),
      ),
    ).rejects.toThrow();
  });

  it("queues approaching once, then exceeded; no event while the status holds or falls", async () => {
    const kek = kekFromBytes(randomBytes(32));
    await registerWebhookEndpoint(db, kek, org, "https://x.example/h", ["*"]);
    const types = async () =>
      (await db.select().from(outboxEvents)).map((r) => (r.event as { type: string }).type);
    await recordCounterEntry(db, entry("t1", rational(8_500n), "2026-03-01"));
    await snap("2026-04-01");
    await snap("2026-04-02");
    expect(await types()).toEqual(["com.levyrail.obligation.approaching"]);
    await recordCounterEntry(db, entry("t2", rational(2_000n), "2026-05-01"));
    await snap("2026-06-01");
    expect(await types()).toEqual([
      "com.levyrail.obligation.approaching",
      "com.levyrail.obligation.exceeded",
    ]);
    await snap("2026-04-02"); // looking back: below/approaching, no new event
    expect(await types()).toHaveLength(2);
  });
});
