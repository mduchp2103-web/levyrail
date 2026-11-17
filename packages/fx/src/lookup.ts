import { type Db, fxRates } from "@levyrail/db";
import { rational } from "@levyrail/money";
import { and, desc, eq, gte, lte } from "drizzle-orm";
import { addDays, assertIsoDate } from "./dates.js";
import { type FxRate, type FxSource, digitsToString, isFxSource } from "./rate.js";

export interface RateQuery {
  source: FxSource;
  base: string;
  quote: string;
  date: string;
}

export class NoRateError extends Error {
  override readonly name = "NoRateError";
  constructor(
    readonly query: RateQuery & { maxDaysBack?: number },
    message: string,
  ) {
    super(message);
  }
}

type Row = typeof fxRates.$inferSelect;

function toFxRate(row: Row): FxRate {
  if (!isFxSource(row.source)) throw new Error(`Unknown fx source ${row.source}`);
  return {
    base: row.base,
    quote: row.quote,
    rateDate: row.rateDate,
    rate: rational(row.rateNum, row.rateDen),
    derived: false,
    derivation: {
      kind: "published",
      source: row.source,
      published: digitsToString(row.rateNum, row.rateDen),
      sourceRef: row.sourceRef,
    },
  };
}

const pairIs = (q: RateQuery) =>
  and(eq(fxRates.source, q.source), eq(fxRates.base, q.base), eq(fxRates.quote, q.quote));

/** The rate published for exactly `date`. Never falls back to another day. */
export async function getRate(db: Db, q: RateQuery): Promise<FxRate> {
  assertIsoDate(q.date);
  const [row] = await db
    .select()
    .from(fxRates)
    .where(and(pairIs(q), eq(fxRates.rateDate, q.date)));
  if (row === undefined) {
    throw new NoRateError(q, `No ${q.source} rate ${q.base}/${q.quote} published for ${q.date}`);
  }
  return toFxRate(row);
}

/**
 * The most recent rate published on or before `date`, at most `maxDaysBack`
 * calendar days earlier. `rateDate` is the day actually used.
 */
export async function getLatestRateOnOrBefore(
  db: Db,
  q: RateQuery & { maxDaysBack: number },
): Promise<{ rate: FxRate; rateDate: string }> {
  if (!Number.isSafeInteger(q.maxDaysBack) || q.maxDaysBack < 0) {
    throw new RangeError(`maxDaysBack must be a non-negative integer, got ${q.maxDaysBack}`);
  }
  const earliest = addDays(q.date, -q.maxDaysBack);
  const [row] = await db
    .select()
    .from(fxRates)
    .where(and(pairIs(q), lte(fxRates.rateDate, q.date), gte(fxRates.rateDate, earliest)))
    .orderBy(desc(fxRates.rateDate))
    .limit(1);
  if (row === undefined) {
    throw new NoRateError(
      q,
      `No ${q.source} rate ${q.base}/${q.quote} published between ${earliest} and ${q.date}`,
    );
  }
  return { rate: toFxRate(row), rateDate: row.rateDate };
}
