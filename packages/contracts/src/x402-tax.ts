import { z } from "zod";
import { CanonicalExactDecimal } from "./numbers.js";
import { type Problem, problem } from "./problem.js";
import type { Quote, QuoteOption } from "./quote.js";

/** x402 extension key. */
export const LEVYRAIL_TAX = "levyrail-tax";
/** Request header carrying the buyer's TaxProfile token (sent before any price is shown). */
export const TAX_PROFILE_HEADER = "LEVYRAIL-TAX-PROFILE";
/** Extension versions this code reads. Additive fields keep "1"; a breaking change adds "2". */
export const SUPPORTED_VERSIONS = ["1"] as const;

/** `info` fields that change on every 402; x402 servers skip them when checking the client's echo. */
export const DYNAMIC_INFO_FIELDS = [
  "quote",
  "quote_id",
  "expires_at",
  "jurisdiction",
  "mechanism",
  "vat_category",
  "rate",
  "tax_currency",
  "seller_tax_id",
  "invoice_policy",
  "receipt_url",
  "options",
  "tax_profile_applied",
  "fallback",
];

export const TaxInfoOption = z
  .object({
    network: z.string(),
    asset_id: z.string(),
    pay_to: z.string(),
    amount_atomic: z.string().regex(/^(0|[1-9]\d*)$/),
    display: z.string(),
    net: CanonicalExactDecimal,
    tax: CanonicalExactDecimal,
    tax_amount_in_tax_currency: CanonicalExactDecimal,
  })
  .strict();

const Readable = {
  quote_id: z.string(),
  expires_at: z.iso.datetime({ offset: true }),
  jurisdiction: z.string(),
  mechanism: z.string(),
  vat_category: z.string(),
  rate: CanonicalExactDecimal,
  tax_currency: z.string(),
  seller_tax_id: z.string().nullable(),
  invoice_policy: z.string(),
  receipt_url: z.url(),
  options: z.array(TaxInfoOption).min(1),
};

/** `extensions["levyrail-tax"].info` in a PaymentRequired. Either a signed quote or a declared fallback. */
export const LevyrailTaxInfo = z.union([
  z
    .object({
      version: z.literal("1"),
      accepts_tax_profile: z.boolean(),
      tax_profile_applied: z.boolean(),
      /** JWS compact: the copy that counts for the middleware. */
      quote: z.string().regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
      ...Readable,
    })
    .strict(),
  z
    .object({
      version: z.literal("1"),
      accepts_tax_profile: z.boolean(),
      tax_profile_applied: z.literal(false),
      /** No signed quote: the seller's declared tax-inclusive price list was used. */
      fallback: z.object({ reason: z.string(), policy_ref: z.string() }).strict(),
    })
    .strict(),
]);
export type LevyrailTaxInfo = z.infer<typeof LevyrailTaxInfo>;

/** JSON Schema (draft 2020-12) of `info`, sent as `extensions["levyrail-tax"].schema`. */
export const levyrailTaxInfoSchema = (): Record<string, unknown> =>
  z.toJSONSchema(LevyrailTaxInfo, { target: "draft-2020-12" });

/** `extensions["levyrail-tax"].info` in a PAYMENT-RESPONSE. */
export const LevyrailTaxSettlementInfo = z
  .object({ quote_id: z.string(), receipt_id: z.string(), receipt_url: z.url() })
  .strict();

/** Reads a version from `info`; unknown versions are refused, never guessed. */
export function checkTaxInfoVersion(info: unknown): { ok: true } | { ok: false; problem: Problem } {
  const v = (info as { version?: unknown } | null)?.version;
  return typeof v === "string" && (SUPPORTED_VERSIONS as readonly string[]).includes(v)
    ? { ok: true }
    : {
        ok: false,
        problem: problem("extension_version_unsupported", {
          detail: `levyrail-tax version ${String(v)}`,
        }),
      };
}

// ---------- Matching x402 accepts[] with quote options, by field ----------

/** The x402 shape of a payment requirement (spec v2 §5.1). */
export interface X402Accept {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

const isEvm = (network: string) => network.startsWith("eip155:");
const same = (network: string, a: string, b: string) =>
  isEvm(network) ? a.toLowerCase() === b.toLowerCase() : a === b;
/** Token address / mint from a CAIP-19 id (`eip155:8453/erc20:0xabc` → `0xabc`). */
export const assetReference = (assetId: string): string =>
  assetId.slice(assetId.lastIndexOf(":") + 1);
/** Address from a CAIP-10 account id. */
export const accountAddress = (accountId: string): string =>
  accountId.slice(accountId.lastIndexOf(":") + 1);

type MatchFields = Pick<X402Accept, "network" | "asset" | "payTo"> & { amount?: string };

/** True if an accepts[] entry is this option (network, asset, payTo and, if given, amount). */
export function acceptMatchesOption(a: MatchFields, o: QuoteOption): boolean {
  return (
    a.network === o.network &&
    same(a.network, a.asset, assetReference(o.payment.asset_id)) &&
    same(a.network, a.payTo, accountAddress(o.pay_to)) &&
    (a.amount === undefined || a.amount === o.payment.amount_atomic)
  );
}

export function findOption(quote: Quote, a: MatchFields): number {
  return quote.options.findIndex((o) => acceptMatchesOption(a, o));
}

export const readableOption = (o: QuoteOption): z.infer<typeof TaxInfoOption> => ({
  network: o.network,
  asset_id: o.payment.asset_id,
  pay_to: o.pay_to,
  amount_atomic: o.payment.amount_atomic,
  display: o.payment.display,
  net: o.price_split.net,
  tax: o.price_split.tax,
  tax_amount_in_tax_currency: o.tax.tax_amount,
});

/** Reasons that say a TaxProfile token was sent but did not shape the quote. */
export const TAX_PROFILE_NOT_APPLIED_REASONS = [
  "TAX_PROFILE_SERVICE_UNAVAILABLE",
  "TAX_PROFILE_INVALID",
] as const;

export function quoteInfo(quote: Quote, jws: string, acceptsTaxProfile: boolean): LevyrailTaxInfo {
  const first = quote.options[0];
  if (first === undefined) throw new RangeError("quote has no options");
  return {
    version: "1",
    accepts_tax_profile: acceptsTaxProfile,
    // The ref is set whenever a token was sent; it only counts as applied if it was resolved.
    tax_profile_applied:
      quote.tax_profile_ref !== null &&
      !quote.review_reasons.some((r) =>
        (TAX_PROFILE_NOT_APPLIED_REASONS as readonly string[]).includes(r),
      ),
    quote: jws,
    quote_id: quote.quote_id,
    expires_at: quote.expires_at,
    jurisdiction: quote.jurisdiction,
    mechanism: quote.mechanism,
    vat_category: quote.vat_category,
    rate: first.tax.rate,
    tax_currency: first.tax.tax_currency,
    seller_tax_id: quote.seller_tax_id,
    invoice_policy: quote.invoice_policy,
    receipt_url: quote.evidence_receipt.url,
    options: quote.options.map(readableOption),
  };
}

export interface BuildPaymentRequiredInput {
  /** x402 ResourceInfo; `url` is required by the spec. */
  resource: { url: string; description?: string; mimeType?: string };
  /** Payment options the seller offers (amount is ignored: the quote decides it). */
  accepts: Omit<X402Accept, "amount">[];
  quote: Quote;
  jws: string;
  acceptsTaxProfile: boolean;
  error?: string;
}

/**
 * x402 v2 PaymentRequired with the `levyrail-tax` extension. Each accepts[i].amount is the
 * amount of the quote option that matches it by network, asset and payTo. Plain object,
 * no SDK needed at run time.
 */
export function buildLevyrailPaymentRequired(input: BuildPaymentRequiredInput) {
  const accepts = input.accepts.map((a) => {
    const i = findOption(input.quote, a);
    const o = input.quote.options[i];
    if (o === undefined)
      throw new RangeError(`no quote option for ${a.network} ${a.asset} ${a.payTo}`);
    return { ...a, amount: o.payment.amount_atomic };
  });
  return {
    x402Version: 2 as const,
    ...(input.error === undefined ? {} : { error: input.error }),
    resource: input.resource,
    accepts,
    extensions: {
      [LEVYRAIL_TAX]: {
        info: quoteInfo(input.quote, input.jws, input.acceptsTaxProfile),
        schema: levyrailTaxInfoSchema(),
      },
    },
  };
}

export type PaymentCheck =
  | { ok: true; option_index: number }
  | {
      ok: false;
      reason:
        | "expired"
        | "tax_profile_mismatch"
        | "network_mismatch"
        | "asset_mismatch"
        | "pay_to_mismatch"
        | "amount_mismatch";
    };

/**
 * Checks the payment the client signed (`accepted`) against a verified quote, without calling
 * Levyrail. `taxProfileRef` is sha256 of the TaxProfile token on this request (or null).
 */
export function checkPaymentAgainstQuote(
  quote: Quote,
  accepted: Pick<X402Accept, "network" | "asset" | "payTo" | "amount">,
  now: Date,
  taxProfileRef: string | null,
): PaymentCheck {
  if (now.getTime() > Date.parse(quote.expires_at)) return { ok: false, reason: "expired" };
  if (quote.tax_profile_ref !== taxProfileRef) return { ok: false, reason: "tax_profile_mismatch" };
  const onNet = quote.options.filter((o) => o.network === accepted.network);
  if (onNet.length === 0) return { ok: false, reason: "network_mismatch" };
  const sameAsset = onNet.filter((o) =>
    same(accepted.network, accepted.asset, assetReference(o.payment.asset_id)),
  );
  if (sameAsset.length === 0) return { ok: false, reason: "asset_mismatch" };
  const samePayTo = sameAsset.filter((o) =>
    same(accepted.network, accepted.payTo, accountAddress(o.pay_to)),
  );
  if (samePayTo.length === 0) return { ok: false, reason: "pay_to_mismatch" };
  const i = findOption(quote, accepted);
  return i < 0 ? { ok: false, reason: "amount_mismatch" } : { ok: true, option_index: i };
}
