import { canonicalAccountId, canonicalAssetId } from "@levyrail/assets";
import {
  type Quote,
  QuoteBindRequest,
  type QuoteBindResult,
  verifyQuote,
} from "@levyrail/contracts";
import { type BindResult, bindQuote, taxQuotes, transactions, withOrg } from "@levyrail/db";
import { and, eq } from "drizzle-orm";
import type { QuoteServiceDeps } from "./create.js";

/** The request cannot be answered with a bind outcome: it is malformed or refers to nothing. */
export class QuoteBindError extends Error {
  override readonly name = "QuoteBindError";
  constructor(
    readonly code:
      "quote_invalid" | "quote_not_found" | "payment_not_found" | "payment_request_mismatch",
    message: string,
  ) {
    super(message);
  }
}

const REASON: Record<Exclude<BindResult, "bound">, string> = {
  expired: "QUOTE_EXPIRED",
  amount_mismatch: "QUOTE_AMOUNT_MISMATCH",
  asset_mismatch: "QUOTE_ASSET_MISMATCH",
  pay_to_mismatch: "QUOTE_PAY_TO_MISMATCH",
  already_bound: "QUOTE_REUSED",
  snapshot_mismatch: "QUOTE_SNAPSHOT_MISMATCH",
};

export const toBindResult = (quoteId: string, outcome: BindResult): QuoteBindResult => ({
  outcome,
  quote_id: quoteId,
  determination_status: outcome === "bound" ? "final" : "needs_review",
  review_reasons: outcome === "bound" ? [] : [REASON[outcome]],
});

/** Seconds of tolerance that effectively switch off verifyQuote's own clock checks. */
const NO_CLOCK_CHECK = 1_000_000_000;

/**
 * Checks the quote's signature and schema (not the clock: the lifecycle decides expiry at the
 * time the payment settled) and returns it.
 */
export async function verifySignedQuote(deps: QuoteServiceDeps, jws: string): Promise<Quote> {
  const v = await verifyQuote(jws, deps.signingKey.jwks, deps.clock.now(), NO_CLOCK_CHECK);
  if (!v.ok) throw new QuoteBindError("quote_invalid", `quote ${v.reason}`);
  return v.quote;
}

export interface BindPayment {
  readonly quote: Quote;
  readonly optionIndex: number;
  readonly transactionId: string;
  /** CAIP-10 account the money went to. */
  readonly payTo: string;
  readonly settledAt: Date;
}

/** Binds a verified quote to a stored payment; every attempt is recorded by the database. */
export async function bindVerifiedQuote(
  deps: QuoteServiceDeps,
  orgId: string,
  p: BindPayment,
): Promise<BindResult> {
  const [known] = await deps.db
    .select({ id: taxQuotes.id })
    .from(taxQuotes)
    .where(and(eq(taxQuotes.orgId, orgId), eq(taxQuotes.quoteId, p.quote.quote_id)));
  if (known === undefined)
    throw new QuoteBindError("quote_not_found", `quote ${p.quote.quote_id} is not known`);
  return withOrg(deps.db, orgId, (tx) =>
    bindQuote(tx, {
      orgId,
      quoteId: p.quote.quote_id,
      optionIndex: p.optionIndex,
      transactionId: p.transactionId,
      payTo: p.payTo,
      now: p.settledAt,
    }),
  );
}

/** `POST /v1/quotes/{id}/bind`: the payment must already have been reported (ingested). */
export async function bindQuotePayment(
  deps: QuoteServiceDeps,
  orgId: string,
  rawRequest: unknown,
): Promise<QuoteBindResult> {
  const req = QuoteBindRequest.parse(rawRequest);
  const quote = await verifySignedQuote(deps, req.quote);
  const pay = req.payment;
  const tx = pay.network.startsWith("eip155:") ? pay.transaction.toLowerCase() : pay.transaction;
  const [row] = await deps.db
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.orgId, orgId),
        eq(transactions.rail, "x402"),
        eq(transactions.externalRef, `${pay.network}:${tx}`),
      ),
    );
  if (row === undefined)
    throw new QuoteBindError("payment_not_found", "no payment with this transaction was reported");
  if (
    row.amountMinor !== BigInt(pay.amount_atomic) ||
    row.assetId !== canonicalAssetId(pay.asset_id)
  )
    throw new QuoteBindError(
      "payment_request_mismatch",
      "the request's amount or asset differs from the reported payment",
    );
  const outcome = await bindVerifiedQuote(deps, orgId, {
    quote,
    optionIndex: req.option_index,
    transactionId: row.id,
    payTo: canonicalAccountId(pay.pay_to),
    settledAt: new Date(pay.settled_at),
  });
  return toBindResult(quote.quote_id, outcome);
}
