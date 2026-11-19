import type { Quote } from "@levyrail/contracts";
import { jcsSha256 } from "@levyrail/contracts";
import { type Facts, determineTax, factsSchema } from "@levyrail/core";
import { factsSnapshots, saveFactsSnapshot, withOrg } from "@levyrail/db";
import { and, eq } from "drizzle-orm";
import type { QuoteServiceDeps } from "./create.js";
import { recordDetermination, recordReviewDetermination } from "./determination.js";
import { engineInput, factsToJson } from "./facts.js";
import { factsWithFx } from "./fx.js";

export interface FinalResult {
  readonly determinationId: string;
  readonly status: "calculated" | "needs_review" | "pending_validation" | "unsupported";
  readonly reviewReasons: readonly string[];
}

export interface FinalInput {
  readonly quote: Quote;
  readonly optionIndex: number;
  readonly transactionId: string;
  /** The tax point: when the payment really settled. */
  readonly settledAt: Date;
  /** What was paid, smallest unit. */
  readonly paidAtomic: bigint;
}

/** Facts of one option as stored in a quote's snapshot (amounts back to bigint). */
export function factsFromSnapshot(content: unknown, optionIndex: number): Facts | null {
  const list = (content as { facts?: unknown[] } | null)?.facts;
  const f = list?.[optionIndex] as { consideration?: { amount_atomic?: string } } | undefined;
  if (f?.consideration?.amount_atomic === undefined) return null;
  return factsSchema.parse({
    ...f,
    consideration: { ...f.consideration, amount_atomic: BigInt(f.consideration.amount_atomic) },
  });
}

/**
 * The final determination of a payment that was bound to a quote: the quote's own facts,
 * recomputed at the real tax point (`settledAt`). A stablecoin has no accepted price source
 * yet, so it goes to `needs_review` (VALUATION_PROVIDER_NOT_CONFIGURED); the nominal peg ratio
 * is only for quotes (founder decision 3). Stored with links to the quote and the payment.
 */
export async function finalDeterminationForBoundQuote(
  deps: QuoteServiceDeps,
  orgId: string,
  input: FinalInput,
): Promise<FinalResult> {
  const { quote } = input;
  const id = deps.ids.uuid();
  const base = {
    id,
    basis: "final" as const,
    quoteId: quote.quote_id,
    transactionId: input.transactionId,
    computedAt: input.settledAt,
  };
  const review = async (reasons: string[], hash: string | null = null): Promise<FinalResult> => {
    await withOrg(deps.db, orgId, (tx) =>
      recordReviewDetermination(tx, orgId, {
        ...base,
        jurisdiction: quote.jurisdiction,
        taxType: quote.tax_type,
        reasons,
        factsSnapshotHash: hash,
        rulePacks: quote.rule_packs,
      }),
    );
    return { determinationId: id, status: "needs_review", reviewReasons: reasons };
  };

  const [snap] = await deps.db
    .select({ content: factsSnapshots.content })
    .from(factsSnapshots)
    .where(
      and(eq(factsSnapshots.orgId, orgId), eq(factsSnapshots.hash, quote.facts_snapshot_hash)),
    );
  const stored = snap === undefined ? null : factsFromSnapshot(snap.content, input.optionIndex);
  if (stored === null) return review(["FACTS_SNAPSHOT_MISSING"]);

  let valuation: Facts["valuation"] = null;
  if (!stored.consideration.is_fiat) {
    valuation = await deps.valuation.valueAt(
      stored.consideration.asset_id,
      input.settledAt,
      "final",
    );
    if (valuation === null)
      return review(["VALUATION_PROVIDER_NOT_CONFIGURED"], quote.facts_snapshot_hash);
  }
  const packs = await deps.rulePacks.packsAt(input.settledAt);
  const obligations = { supplier: await deps.obligations.supplier(orgId, input.settledAt) };
  // The quote's exchange rate belongs to the quote's tax point day, not to this one.
  const rest: Facts = { ...stored };
  delete rest.fx;
  const facts = await factsWithFx(
    deps.fx,
    packs,
    obligations,
    input.settledAt,
    stored.fx_policy.method,
    {
      ...rest,
      supply: { ...stored.supply, tax_point: input.settledAt.toISOString() },
      valuation,
    },
    "final",
  );
  const snapshot = {
    schema: "levyrail.facts-snapshot.v1",
    basis: "final",
    quote_id: quote.quote_id,
    obligations,
    facts: [factsToJson(facts)],
  };
  const hash = jcsSha256(snapshot);
  await withOrg(deps.db, orgId, (tx) => saveFactsSnapshot(tx, orgId, snapshot));
  const d = determineTax(
    engineInput(
      facts,
      {
        determination_id: id,
        quote_id: quote.quote_id,
        facts_snapshot_hash: hash,
        payment_ref: input.transactionId,
        supply_id: null,
      },
      obligations,
      "final",
    ),
    packs,
  );
  const packNames = d.rule_packs_read.map((j) => `${j}@${packs[j]?.meta.version ?? "?"}`);
  if (d.status === "calculated" && d.payment_side !== null) {
    const ps = d.payment_side;
    const payable =
      (ps.net.num * ps.tax.den + ps.tax.num * ps.net.den) * 10n ** BigInt(ps.decimals);
    if (payable !== input.paidAtomic * ps.net.den * ps.tax.den)
      return review(["FINAL_AMOUNT_DIFFERS_FROM_PAYMENT"], hash);
  }
  await withOrg(deps.db, orgId, (tx) =>
    recordDetermination(tx, orgId, d, { ...base, rulePacks: packNames }),
  );
  return {
    determinationId: id,
    status: d.status,
    reviewReasons: d.review_reasons.map((r) => r.split(":")[0] ?? r),
  };
}
