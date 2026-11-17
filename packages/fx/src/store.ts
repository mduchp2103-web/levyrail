import { type Db, fxRates } from "@levyrail/db";
import { and, eq } from "drizzle-orm";
import { equals, rational } from "@levyrail/money";
import { type PublishedRate, digitsToString, sourceDigits } from "./rate.js";

export interface FxConflict {
  rate: PublishedRate;
  /** The value already stored, exactly as it was published. Kept unchanged. */
  stored: string;
  storedRef: string | null;
}

export interface StoreSummary {
  inserted: number;
  duplicates: number;
  conflicts: FxConflict[];
}

export const describeConflict = (c: FxConflict): string =>
  `CONFLICT ${c.rate.source} ${c.rate.base}/${c.rate.quote} ${c.rate.rateDate}: ` +
  `stored ${c.stored} (${c.storedRef ?? "-"}), source now says ${c.rate.published} ` +
  `(${c.rate.sourceRef ?? "-"}). Stored value kept; investigate before using this rate.`;

/**
 * Appends rates to fx_rates. Same key and same value: skipped. Same key and a
 * different value: never overwritten; reported as a conflict and warned about.
 */
export async function storeRates(
  db: Db,
  rates: readonly PublishedRate[],
  warn: (message: string) => void = console.warn,
): Promise<StoreSummary> {
  const summary: StoreSummary = { inserted: 0, duplicates: 0, conflicts: [] };
  for (const r of rates) {
    const { num, den } = sourceDigits(r.published);
    const key = { source: r.source, base: r.base, quote: r.quote, rateDate: r.rateDate };
    const added = await db
      .insert(fxRates)
      .values({ ...key, rateNum: num, rateDen: den, sourceRef: r.sourceRef })
      .onConflictDoNothing({
        target: [fxRates.source, fxRates.base, fxRates.quote, fxRates.rateDate],
      })
      .returning({ id: fxRates.id });
    if (added.length > 0) {
      summary.inserted++;
      continue;
    }
    const [old] = await db
      .select()
      .from(fxRates)
      .where(
        and(
          eq(fxRates.source, r.source),
          eq(fxRates.base, r.base),
          eq(fxRates.quote, r.quote),
          eq(fxRates.rateDate, r.rateDate),
        ),
      );
    if (old === undefined) throw new Error(`fx_rates row vanished for ${JSON.stringify(key)}`);
    if (equals(rational(old.rateNum, old.rateDen), rational(num, den))) {
      summary.duplicates++;
    } else {
      const conflict = {
        rate: r,
        stored: digitsToString(old.rateNum, old.rateDen),
        storedRef: old.sourceRef,
      };
      summary.conflicts.push(conflict);
      warn(describeConflict(conflict));
    }
  }
  return summary;
}
