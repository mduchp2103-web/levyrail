import { canonicalAccountId } from "@levyrail/assets";
import { PaymentSettledEvent } from "@levyrail/contracts";
import { observations, rawEvents, taxDeterminations, taxQuotes, transactions } from "@levyrail/db";
import {
  type FinalResult,
  type QuoteServiceDeps,
  bindVerifiedQuote,
  finalDeterminationForBoundQuote,
  recordReviewDetermination,
  toBindResult,
  verifySignedQuote,
  QuoteBindError,
} from "@levyrail/quote-service";
import { and, asc, eq, sql } from "drizzle-orm";

export interface SettleResult extends FinalResult {
  /** Outcome of binding the quote; null when the payment named no quote. */
  readonly bind: string | null;
  /** False when a final determination already existed (nothing was done). */
  readonly created: boolean;
}

/**
 * Turns a stored payment into its final determination (brief 16, PR C):
 * - the event names a quote → bind it (db `bindQuote`, which records the attempt), then
 *   calculate again at the real tax point; a bind that is not `bound` (expired, reused, wrong
 *   amount…) gives a final determination in `needs_review` with the reason;
 * - no quote (`gross_fallback`, `not_used`) → `needs_review`, `NO_BOUND_QUOTE`.
 * One final determination per payment: running it again returns the stored one. Concurrent
 * runs are serialised by an advisory lock on the payment.
 */
export async function settlePayment(
  deps: QuoteServiceDeps,
  orgId: string,
  transactionId: string,
): Promise<SettleResult> {
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${transactionId}, 1))`);
    const d: QuoteServiceDeps = { ...deps, db: tx };
    const [existing] = await tx
      .select()
      .from(taxDeterminations)
      .where(
        and(
          eq(taxDeterminations.orgId, orgId),
          eq(taxDeterminations.transactionId, transactionId),
          eq(taxDeterminations.basis, "final"),
        ),
      );
    if (existing !== undefined) {
      return {
        determinationId: existing.id,
        status: existing.status as FinalResult["status"],
        reviewReasons: existing.reviewReasons,
        bind: null,
        created: false,
      };
    }
    const [pay] = await tx
      .select()
      .from(transactions)
      .where(and(eq(transactions.orgId, orgId), eq(transactions.id, transactionId)));
    if (pay === undefined) throw new RangeError(`payment ${transactionId} not found`);

    // What the middleware reported: the first CloudEvent seen for this payment.
    const raws = await tx
      .select({ payload: rawEvents.payload })
      .from(observations)
      .innerJoin(rawEvents, eq(rawEvents.id, observations.rawEventId))
      .where(eq(observations.transactionId, transactionId))
      .orderBy(asc(observations.observedAt));
    const event = raws
      .map((r) => PaymentSettledEvent.safeParse(r.payload))
      .find((p) => p.success)?.data;

    const review = async (
      reasons: string[],
      quoteId: string | null,
      bind: string | null,
      jurisdiction: string | null = null,
      taxType: string | null = null,
    ): Promise<SettleResult> => {
      const id = deps.ids.uuid();
      await recordReviewDetermination(tx, orgId, {
        id,
        basis: "final",
        quoteId,
        transactionId,
        jurisdiction,
        taxType,
        reasons,
        computedAt: pay.occurredAt,
        factsSnapshotHash: null,
        rulePacks: [],
      });
      return {
        determinationId: id,
        status: "needs_review",
        reviewReasons: reasons,
        bind,
        created: true,
      };
    };

    const data = event?.data;
    if (data?.quote_id == null || data.quote_outcome !== "bound" || data.option_index === null)
      return review(["NO_BOUND_QUOTE"], null, null);

    const [row] = await tx
      .select({ jws: taxQuotes.jws })
      .from(taxQuotes)
      .where(and(eq(taxQuotes.orgId, orgId), eq(taxQuotes.quoteId, data.quote_id)));
    if (row === undefined) return review(["QUOTE_NOT_FOUND"], null, null);
    let quote;
    try {
      quote = await verifySignedQuote(d, row.jws);
    } catch (e) {
      if (e instanceof QuoteBindError)
        return review(["QUOTE_SIGNATURE_INVALID"], data.quote_id, null);
      throw e;
    }
    const outcome = await bindVerifiedQuote(d, orgId, {
      quote,
      optionIndex: data.option_index,
      transactionId,
      payTo: canonicalAccountId(data.payment.payee),
      settledAt: pay.occurredAt,
    });
    if (outcome !== "bound") {
      return review(
        toBindResult(quote.quote_id, outcome).review_reasons,
        quote.quote_id,
        outcome,
        quote.jurisdiction,
        quote.tax_type,
      );
    }
    const final = await finalDeterminationForBoundQuote(d, orgId, {
      quote,
      optionIndex: data.option_index,
      transactionId,
      settledAt: pay.occurredAt,
      paidAtomic: pay.amountMinor,
    });
    return { ...final, bind: outcome, created: true };
  });
}
