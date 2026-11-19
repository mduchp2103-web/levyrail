import { uuidv7 } from "@levyrail/contracts";
import { type Rational, compare, mul, negate, rational, sum } from "@levyrail/money";
import { and, desc, eq, lte } from "drizzle-orm";
import type { Db } from "../db.js";
import { enqueueEvent } from "../events/outbox.js";
import {
  type COUNTER_ENTRY_KINDS,
  type COUNTER_SOURCE_KINDS,
  type OBLIGATION_STATUSES,
  obligationCounterEntries,
  obligationSnapshots,
} from "../schema.js";

export type ObligationStatus = (typeof OBLIGATION_STATUSES)[number];

export interface CounterEntryInput {
  readonly orgId: string;
  /** For example `eu_59c_b2c_cross_border` or `eu_24b_reduced_evidence:PL`. */
  readonly counter: string;
  readonly periodYear: number;
  /** Exact, never negative; the entry kind gives the sign. */
  readonly amountEur: Rational;
  readonly sourceKind: (typeof COUNTER_SOURCE_KINDS)[number];
  /** For a `reverse`, the refund's own id (so partial refunds can repeat). */
  readonly sourceId: string;
  readonly entryKind: (typeof COUNTER_ENTRY_KINDS)[number];
  readonly reversesEntryId?: string | null;
  /** The tax point. */
  readonly effectiveAt: Date;
  readonly recordedAt?: Date;
}

/** Adds an entry. The same (counter, source id, kind) again changes nothing: `duplicate`. */
export async function recordCounterEntry(
  db: Db,
  e: CounterEntryInput,
): Promise<{ status: "recorded" | "duplicate"; id: string | null }> {
  const a = rational(e.amountEur.num, e.amountEur.den);
  const [row] = await db
    .insert(obligationCounterEntries)
    .values({
      orgId: e.orgId,
      counter: e.counter,
      periodYear: e.periodYear,
      amountEurNum: a.num,
      amountEurDen: a.den,
      sourceKind: e.sourceKind,
      sourceId: e.sourceId,
      entryKind: e.entryKind,
      reversesEntryId: e.reversesEntryId ?? null,
      effectiveAt: e.effectiveAt,
      ...(e.recordedAt === undefined ? {} : { recordedAt: e.recordedAt }),
    })
    .onConflictDoNothing()
    .returning({ id: obligationCounterEntries.id });
  return row === undefined ? { status: "duplicate", id: null } : { status: "recorded", id: row.id };
}

export interface Threshold {
  /** In EUR, exact. */
  readonly amount: Rational;
  /** The tax rule that sets the threshold. */
  readonly ruleId: string;
}

/** "Approaching" starts at 80 % of the threshold (compared as fractions). */
const APPROACH = rational(4n, 5n);

/** Pure: `exceeded` when either year is above the threshold, `approaching` from 80 % this year. */
export function obligationStatus(
  current: Rational,
  previous: Rational,
  threshold: Rational,
): ObligationStatus {
  if (compare(current, threshold) > 0 || compare(previous, threshold) > 0) return "exceeded";
  return compare(current, mul(threshold, APPROACH)) >= 0 ? "approaching" : "below";
}

/** Sum of a counter in one year, counting only entries effective by `asOf` and recorded by `knownAt`. */
async function yearTotal(
  db: Db,
  orgId: string,
  counter: string,
  year: number,
  asOf: Date,
  knownAt: Date,
): Promise<Rational> {
  const rows = await db
    .select()
    .from(obligationCounterEntries)
    .where(
      and(
        eq(obligationCounterEntries.orgId, orgId),
        eq(obligationCounterEntries.counter, counter),
        eq(obligationCounterEntries.periodYear, year),
        lte(obligationCounterEntries.effectiveAt, asOf),
        lte(obligationCounterEntries.recordedAt, knownAt),
      ),
    );
  return sum(
    rows.map((r) => {
      const v = rational(r.amountEurNum, r.amountEurDen);
      return r.entryKind === "add" ? v : negate(v);
    }),
  );
}

/**
 * Totals the counter for the year of `asOf` (UTC) and the year before, as known at `knownAt`
 * (an entry that arrives later never changes an answer given earlier), stores a snapshot, and
 * returns its id. When the status rises to `approaching` or `exceeded`, an outbox event
 * `com.levyrail.obligation.approaching` / `.exceeded` is queued in the same transaction.
 */
export async function computeObligationSnapshot(
  db: Db,
  orgId: string,
  counter: string,
  asOf: Date,
  knownAt: Date,
  threshold: Threshold,
): Promise<{ id: string; status: ObligationStatus }> {
  const year = asOf.getUTCFullYear();
  const current = await yearTotal(db, orgId, counter, year, asOf, knownAt);
  const previous = await yearTotal(db, orgId, counter, year - 1, asOf, knownAt);
  const status = obligationStatus(current, previous, threshold.amount);
  const th = rational(threshold.amount.num, threshold.amount.den);
  const [before] = await db
    .select({ status: obligationSnapshots.status })
    .from(obligationSnapshots)
    .where(and(eq(obligationSnapshots.orgId, orgId), eq(obligationSnapshots.counter, counter)))
    .orderBy(desc(obligationSnapshots.computedAt), desc(obligationSnapshots.id))
    .limit(1);
  const computedAt = new Date();
  const [row] = await db
    .insert(obligationSnapshots)
    .values({
      orgId,
      counter,
      asOf,
      knownAt,
      currentYearTotalNum: current.num,
      currentYearTotalDen: current.den,
      previousYearTotalNum: previous.num,
      previousYearTotalDen: previous.den,
      thresholdEurNum: th.num,
      thresholdEurDen: th.den,
      thresholdRuleId: threshold.ruleId,
      status,
      computedAt,
    })
    .returning({ id: obligationSnapshots.id });
  if (row === undefined) throw new Error("snapshot insert returned no row");
  const was: ObligationStatus = (before?.status as ObligationStatus | undefined) ?? "below";
  const rank = { below: 0, approaching: 1, exceeded: 2 } as const;
  if (status !== "below" && rank[status] > rank[was]) {
    await enqueueEvent(
      db,
      orgId,
      {
        specversion: "1.0",
        id: uuidv7(),
        type: `com.levyrail.obligation.${status}`,
        source: "levyrail",
        time: computedAt.toISOString(),
        datacontenttype: "application/json",
        tenantid: orgId,
        recordedat: computedAt.toISOString(),
        data: {
          snapshot_id: row.id,
          counter,
          status,
          threshold_rule_id: threshold.ruleId,
          as_of: asOf.toISOString(),
        },
      },
      computedAt,
    );
  }
  return { id: row.id, status };
}
