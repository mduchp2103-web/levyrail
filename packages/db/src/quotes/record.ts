import { canonicalAccountId, canonicalAssetId } from "@levyrail/assets";
import { Quote, decodeExact } from "@levyrail/contracts";
import { eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { quoteEvents, taxQuoteOptions, taxQuotes } from "../schema.js";

export interface SignedQuote {
  readonly quote: Quote;
  /** Compact JWS over the quote and the key id it was signed with. */
  readonly jws: string;
  readonly kid: string;
  readonly quoteDeterminationId?: string | null;
}

/**
 * Stores a quote with one row per option and the events created → validated → issued, in one
 * database transaction. The quote is checked with the contracts schema first (net + tax must
 * equal the signed amount exactly, and so on). Storing the same quote id again is `duplicate`.
 */
export async function recordQuote(
  db: Db,
  orgId: string,
  signed: SignedQuote,
): Promise<{ status: "created" | "duplicate" }> {
  const q = Quote.parse(signed.quote);
  const [first] = q.options;
  if (first === undefined) throw new RangeError("a quote needs at least one option");
  for (const o of q.options) {
    if (
      o.tax.rate !== first.tax.rate ||
      o.tax.tax_currency !== first.tax.tax_currency ||
      o.tax.rounding_policy_id !== first.tax.rounding_policy_id
    ) {
      throw new RangeError(
        "all options of a quote share one rate, tax currency and rounding policy",
      );
    }
  }
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: taxQuotes.id })
      .from(taxQuotes)
      .where(eq(taxQuotes.quoteId, q.quote_id));
    if (existing !== undefined) return { status: "duplicate" as const };
    const rate = decodeExact(first.tax.rate);
    await tx.insert(taxQuotes).values({
      quoteId: q.quote_id,
      orgId,
      factsSnapshotHash: q.facts_snapshot_hash,
      usePolicy: q.use_policy,
      maxUses: q.max_uses,
      issuedAt: new Date(q.issued_at),
      expiresAt: new Date(q.expires_at),
      status: q.status,
      resource: q.resource,
      jurisdiction: q.jurisdiction,
      taxType: q.tax_type,
      mechanism: q.mechanism,
      vatCategory: q.vat_category,
      exemptionReasonCode: q.exemption_reason_code,
      liabilityRole: q.liability_role,
      buyerStatusBasis: q.buyer_status_basis,
      taxProfileRef: q.tax_profile_ref,
      sellerTaxId: q.seller_tax_id,
      invoicePolicy: q.invoice_policy,
      rateNum: rate.num,
      rateDen: rate.den,
      taxCurrency: first.tax.tax_currency,
      roundingPolicyId: first.tax.rounding_policy_id,
      rulePacks: q.rule_packs,
      reviewReasons: q.review_reasons,
      quoteDeterminationId: signed.quoteDeterminationId ?? null,
      jws: signed.jws,
      kid: signed.kid,
    });
    await tx.insert(taxQuoteOptions).values(
      q.options.map((o, i) => {
        const [net, tax, base, amount] = [
          decodeExact(o.price_split.net),
          decodeExact(o.price_split.tax),
          decodeExact(o.tax.taxable_base),
          decodeExact(o.tax.tax_amount),
        ];
        return {
          orgId,
          quoteId: q.quote_id,
          optionIndex: i,
          scheme: o.scheme,
          network: o.network,
          assetId: canonicalAssetId(o.payment.asset_id),
          assetDecimals: o.payment.decimals,
          payTo: canonicalAccountId(o.pay_to),
          amountAtomic: BigInt(o.payment.amount_atomic),
          netNum: net.num,
          netDen: net.den,
          taxNum: tax.num,
          taxDen: tax.den,
          taxableBaseNum: base.num,
          taxableBaseDen: base.den,
          taxAmountNum: amount.num,
          taxAmountDen: amount.den,
          fx: o.tax.fx,
          valuation: o.tax.valuation,
        };
      }),
    );
    const at = new Date(q.issued_at);
    for (const state of ["created", "validated", "issued"] as const)
      await tx.insert(quoteEvents).values({ orgId, quoteId: q.quote_id, state, occurredAt: at });
    return { status: "created" as const };
  });
}
