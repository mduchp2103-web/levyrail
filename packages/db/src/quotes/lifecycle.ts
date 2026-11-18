import { canonicalAccountId } from "@levyrail/assets";
import { type QuoteState, nextQuoteState } from "@levyrail/contracts";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import {
  QUOTE_BIND_RESULTS,
  quoteBindings,
  quoteEvents,
  taxQuoteOptions,
  taxQuotes,
  transactions,
} from "../schema.js";

export type BindResult = (typeof QUOTE_BIND_RESULTS)[number];

async function lifecycle(db: Db, quoteId: string): Promise<{ state: QuoteState; uses: number }> {
  const [last] = await db
    .select({ state: quoteEvents.state })
    .from(quoteEvents)
    .where(eq(quoteEvents.quoteId, quoteId))
    .orderBy(desc(quoteEvents.seq))
    .limit(1);
  const [n] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(quoteEvents)
    .where(and(eq(quoteEvents.quoteId, quoteId), eq(quoteEvents.state, "bound")));
  if (last === undefined) throw new Error(`quote ${quoteId} has no lifecycle`);
  return { state: last.state as QuoteState, uses: n?.n ?? 0 };
}

export interface BindInput {
  readonly orgId: string;
  readonly quoteId: string;
  readonly optionIndex: number;
  /** The payment (transactions row) the quote is bound to. */
  readonly transactionId: string;
  /** Where the payment went (CAIP-10): must be the option's pay_to. */
  readonly payTo: string;
  /** Hash of the facts as known now; differs from the quote's → snapshot_mismatch. */
  readonly factsSnapshotHash?: string;
  readonly now: Date;
}

/**
 * Binds a quote to a settled payment. Checks in the order of @levyrail/contracts `bindQuote`:
 * asset, pay_to, amount, facts snapshot, then the lifecycle (expired, already bound). Every
 * attempt is recorded in quote_bindings; only `bound` adds a lifecycle event. Deterministic:
 * the clock is `now`. Concurrent binds of one quote are checked one after the other.
 */
export async function bindQuote(db: Db, input: BindInput): Promise<BindResult> {
  return db.transaction(async (tx) => {
    // Serialise binds of one quote. An advisory lock needs no UPDATE right on the append-only
    // table; the triggers on quote_bindings and quote_events still lock the quote row themselves.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${input.quoteId}, 0))`);
    const [q] = await tx
      .select()
      .from(taxQuotes)
      .where(and(eq(taxQuotes.orgId, input.orgId), eq(taxQuotes.quoteId, input.quoteId)));
    if (q === undefined) throw new RangeError(`quote ${input.quoteId} not found`);
    const [o] = await tx
      .select()
      .from(taxQuoteOptions)
      .where(
        and(
          eq(taxQuoteOptions.quoteId, q.quoteId),
          eq(taxQuoteOptions.optionIndex, input.optionIndex),
        ),
      );
    if (o === undefined)
      throw new RangeError(`quote ${q.quoteId} has no option ${String(input.optionIndex)}`);
    const [p] = await tx
      .select()
      .from(transactions)
      .where(and(eq(transactions.orgId, input.orgId), eq(transactions.id, input.transactionId)));
    if (p === undefined) throw new RangeError(`payment ${input.transactionId} not found`);

    let result: BindResult;
    if (p.assetId !== o.assetId || p.assetDecimals !== o.assetDecimals) result = "asset_mismatch";
    else if (canonicalAccountId(input.payTo) !== o.payTo) result = "pay_to_mismatch";
    else if (p.amountMinor !== o.amountAtomic) result = "amount_mismatch";
    else if (
      input.factsSnapshotHash !== undefined &&
      input.factsSnapshotHash !== q.factsSnapshotHash
    )
      result = "snapshot_mismatch";
    else {
      const step = nextQuoteState(
        await lifecycle(tx, q.quoteId),
        "bind",
        {
          use_policy: q.usePolicy as "single_use" | "multi_use",
          max_uses: q.maxUses,
          expires_at: q.expiresAt.toISOString(),
        },
        input.now,
      );
      result = step.ok ? "bound" : step.reason.includes("expired") ? "expired" : "already_bound";
    }
    await tx.insert(quoteBindings).values({
      orgId: input.orgId,
      quoteId: q.quoteId,
      optionIndex: input.optionIndex,
      transactionId: p.id,
      result,
      checkedAt: input.now,
    });
    if (result === "bound")
      await tx
        .insert(quoteEvents)
        .values({ orgId: input.orgId, quoteId: q.quoteId, state: "bound", occurredAt: input.now });
    return result;
  });
}

/** Marks every issued quote of the org whose expiry has passed at `now` as expired. */
export async function expireQuotes(db: Db, orgId: string, now: Date): Promise<string[]> {
  const due = await db
    .select({ quoteId: taxQuotes.quoteId })
    .from(taxQuotes)
    .where(
      and(
        eq(taxQuotes.orgId, orgId),
        lt(taxQuotes.expiresAt, now),
        sql`(select e.state from ${quoteEvents} e where e.quote_id = ${taxQuotes.quoteId} order by e.seq desc limit 1) = 'issued'`,
      ),
    );
  for (const d of due)
    await db
      .insert(quoteEvents)
      .values({ orgId, quoteId: d.quoteId, state: "expired", occurredAt: now });
  return due.map((d) => d.quoteId);
}

/** Voids a quote that is not yet final (consumed, expired or voided). */
export async function voidQuote(
  db: Db,
  orgId: string,
  quoteId: string,
  reason: string,
  now: Date,
): Promise<void> {
  await db.insert(quoteEvents).values({ orgId, quoteId, state: "voided", occurredAt: now, reason });
}
