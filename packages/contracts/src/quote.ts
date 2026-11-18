import { createHash } from "node:crypto";
import { type Rational, add, equals, mul } from "@levyrail/money";
import { z } from "zod";
import { VATEX_CODES, VAT_CATEGORY_CODES } from "./en16931.js";
import {
  AccountId,
  AssetId,
  AtomicValue,
  CanonicalExactDecimal,
  ChainId,
  Decimals,
  atomicToRational,
  decodeExact,
  toDisplay,
} from "./numbers.js";
import { UUID_V7_RE } from "./uuid.js";

const DateTime = z.iso.datetime({ offset: true });
const Country = z.string().regex(/^[A-Z]{2}$/, "must be an ISO 3166-1 alpha-2 code");
const Currency = z.string().regex(/^[A-Z]{3}$/, "must be an ISO 4217 code");
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "must be a hex sha256");
/** Resource URL without query string or fragment. */
const ResourceUrl = z.url().refine((u) => !u.includes("?") && !u.includes("#"), {
  message: "must not carry a query or fragment",
});

// ---------- Money, two sides (audit P0-04) ----------

/** Payment side: what the buyer pays in the payment asset. */
export const PaymentAmount = z
  .object({
    asset_id: AssetId,
    amount_atomic: AtomicValue,
    decimals: Decimals,
    /** Exact major-unit decimal, for display only. */
    display: z.string(),
  })
  .strict();

/** Split of the payment, in the payment asset's major units. */
export const PriceSplit = z
  .object({ net: CanonicalExactDecimal, tax: CanonicalExactDecimal })
  .strict();

export const FxRate = z
  .object({
    /** Tax currency per 1 unit of the valuation currency. */
    rate: CanonicalExactDecimal,
    source: z.string().min(1),
    rate_date: z.iso.date(),
    method: z.string().min(1),
    /** The legal anchor for the rate (e.g. "PL VAT Act art. 31a"). */
    anchor: z.string().min(1),
  })
  .strict();

export const Valuation = z
  .object({
    method: z.string().min(1),
    /** Valuation currency per 1 unit of the payment asset (e.g. USD per USDC). */
    rate: CanonicalExactDecimal,
    source: z.string().min(1),
    as_of: DateTime,
    /** Currency the asset is pegged to, if any. */
    peg: Currency.nullable(),
    /** True if the asset traded off its peg beyond tolerance at `as_of`. */
    depeg: z.boolean(),
  })
  .strict();

/** Tax side: what is declared, in the tax currency. Rounding happens only on documents. */
export const TaxSide = z
  .object({
    tax_currency: Currency,
    taxable_base: CanonicalExactDecimal,
    tax_amount: CanonicalExactDecimal,
    /** Exact rate as a number string, e.g. "0.23" (never "23%"). */
    rate: CanonicalExactDecimal,
    fx: FxRate.nullable(),
    valuation: Valuation.nullable(),
    rounding_policy_id: z.string().min(1),
  })
  .strict();

export const Mechanism = z.enum([
  "standard",
  "reduced",
  "reverse_charge",
  "exempt",
  "out_of_scope",
]);
export const QuoteStatus = z.enum([
  "calculated",
  "needs_review",
  "pending_validation",
  "unsupported",
]);
export const QuoteState = z.enum([
  "created",
  "validated",
  "issued",
  "bound",
  "consumed",
  "expired",
  "voided",
]);
export type QuoteState = z.infer<typeof QuoteState>;

// ---------- Request ----------

export const QuoteRequestOption = z
  .object({
    scheme: z.string().min(1),
    network: ChainId,
    asset_id: AssetId,
    decimals: Decimals,
    pay_to: AccountId,
    /** Seller's price for this option, smallest unit. */
    price_atomic: AtomicValue,
  })
  .strict();

export const QuoteRequest = z
  .object({
    resource: ResourceUrl,
    supply_type: z.string().min(1),
    price_includes_tax: z.boolean(),
    options: z.array(QuoteRequestOption).min(1),
    buyer_evidence: z
      .object({ ip_country: Country.nullable(), declared_country: Country.nullable() })
      .strict(),
    /** Opaque TaxProfile token from the `LEVYRAIL-TAX-PROFILE` header. */
    tax_profile_token: z.string().min(1).nullable(),
    /** Unverified evidence only: never leads to reverse charge. */
    declared_tax_id: z.string().min(1).nullable(),
    requested_at: DateTime,
  })
  .strict();
export type QuoteRequest = z.infer<typeof QuoteRequest>;

// ---------- Quote ----------

export const QuoteOption = z
  .object({
    scheme: z.string().min(1),
    network: ChainId,
    pay_to: AccountId,
    payment: PaymentAmount,
    price_split: PriceSplit,
    tax: TaxSide,
  })
  .strict();
export type QuoteOption = z.infer<typeof QuoteOption>;

const QuoteBase = z
  .object({
    quote_id: z.string().regex(/^qt_[0-9a-f-]{36}$/, "must be qt_ + UUIDv7"),
    state: QuoteState,
    use_policy: z.enum(["single_use", "multi_use"]),
    max_uses: z.number().int().min(2).nullable(),
    issued_at: DateTime,
    expires_at: DateTime,
    status: QuoteStatus,
    facts_snapshot_hash: Sha256Hex,
    jurisdiction: z.string().regex(/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/),
    tax_type: z.enum(["vat", "gst", "consumption_tax", "sales_tax"]),
    mechanism: Mechanism,
    vat_category: z.enum(VAT_CATEGORY_CODES),
    exemption_reason_code: z.enum(VATEX_CODES).nullable(),
    liability_role: z.enum([
      "seller",
      "deemed_supplier",
      "marketplace_facilitator",
      "reverse_charge_buyer",
    ]),
    buyer_status_basis: z.enum(["tax_profile", "customer_account", "none"]),
    /** sha256 (hex) of the TaxProfile token used, never the token itself. */
    tax_profile_ref: Sha256Hex.nullable(),
    seller_tax_id: z.string().min(1).nullable(),
    invoice_policy: z.enum(["per_transaction", "periodic_summary", "none"]),
    evidence_receipt: z.object({ receipt_id: z.string().min(1), url: z.url() }).strict(),
    rule_packs: z.array(z.string().min(1)),
    review_reasons: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)),
    resource: ResourceUrl,
    options: z.array(QuoteOption).min(1),
  })
  .strict();

const r = (s: string): Rational => decodeExact(s);

/** Checks every invariant of a quote; issues are reported against the path. */
function quoteIssues(q: z.infer<typeof QuoteBase>, ctx: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string) => {
    ctx.addIssue({ code: "custom", path, message });
  };
  if (!UUID_V7_RE.test(q.quote_id.slice(3))) issue(["quote_id"], "must be qt_ + UUIDv7");
  if (Date.parse(q.expires_at) <= Date.parse(q.issued_at))
    issue(["expires_at"], "must be after issued_at");
  if ((q.use_policy === "multi_use") !== (q.max_uses !== null)) {
    issue(["max_uses"], "is required for multi_use and must be null for single_use");
  }
  if (q.mechanism === "reverse_charge" && q.buyer_status_basis === "none") {
    issue(
      ["buyer_status_basis"],
      "reverse charge needs a verified buyer status (tax_profile or customer_account)",
    );
  }
  if ((q.buyer_status_basis === "tax_profile") !== (q.tax_profile_ref !== null)) {
    issue(["tax_profile_ref"], "is set exactly when buyer_status_basis is tax_profile");
  }
  const category: Record<z.infer<typeof Mechanism>, readonly string[]> = {
    standard: ["S"],
    reduced: ["S"],
    reverse_charge: ["AE"],
    exempt: ["E", "Z", "K", "G"],
    out_of_scope: ["O"],
  };
  if (!category[q.mechanism].includes(q.vat_category)) {
    issue(["vat_category"], `${q.vat_category} does not fit mechanism ${q.mechanism}`);
  }
  const needsReason = ["E", "AE", "K", "G", "O"].includes(q.vat_category);
  if (needsReason && q.exemption_reason_code === null)
    issue(["exemption_reason_code"], `is required for category ${q.vat_category}`);
  if (!needsReason && q.exemption_reason_code !== null)
    issue(["exemption_reason_code"], `must be null for category ${q.vat_category}`);
  const charged = q.mechanism === "standard" || q.mechanism === "reduced";
  q.options.forEach((o, i) => {
    const at = (k: string) => ["options", i, ...k.split(".")];
    const paid = atomicToRational({ value: o.payment.amount_atomic, decimals: o.payment.decimals });
    if (!equals(paid, add(r(o.price_split.net), r(o.price_split.tax)))) {
      issue(
        at("payment.amount_atomic"),
        "amount_atomic / 10^decimals must equal net + tax exactly",
      );
    }
    if (
      o.payment.display !==
      toDisplay({ value: o.payment.amount_atomic, decimals: o.payment.decimals })
    ) {
      issue(at("payment.display"), "must be the exact major-unit value of amount_atomic");
    }
    if (!o.payment.asset_id.startsWith(`${o.network}/`))
      issue(at("payment.asset_id"), "must be on the option's network");
    if (!o.pay_to.startsWith(`${o.network}:`))
      issue(at("pay_to"), "must be on the option's network");
    const t = o.tax;
    if (!charged && (r(t.tax_amount).num !== 0n || r(o.price_split.tax).num !== 0n)) {
      issue(at("tax.tax_amount"), `must be 0 for ${q.mechanism}`);
    }
    if (charged && !equals(r(t.tax_amount), mul(r(t.taxable_base), r(t.rate)))) {
      issue(at("tax.tax_amount"), "must equal taxable_base × rate exactly");
    }
    // Net in the payment asset → valuation currency → tax currency.
    let base = r(o.price_split.net);
    if (t.valuation !== null) base = mul(base, r(t.valuation.rate));
    if (t.fx !== null) base = mul(base, r(t.fx.rate));
    if (!equals(base, r(t.taxable_base))) {
      issue(at("tax.taxable_base"), "must equal net × valuation.rate × fx.rate exactly");
    }
  });
}

export const Quote = QuoteBase.superRefine((q, ctx) => {
  try {
    quoteIssues(q, ctx);
  } catch {
    // A malformed number was already reported by the field schema; nothing more to check.
  }
});
export type Quote = z.infer<typeof Quote>;

export const sha256Hex = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex");

/**
 * A quote must agree with the request it answers. In particular a buyer-declared tax id
 * without a TaxProfile can never give reverse charge (audit P0-02).
 */
export function quoteMatchesRequest(req: QuoteRequest, q: Quote): string[] {
  const out: string[] = [];
  const ref = req.tax_profile_token === null ? null : sha256Hex(req.tax_profile_token);
  if (q.tax_profile_ref !== ref)
    out.push("tax_profile_ref does not match the request's TaxProfile");
  if (req.tax_profile_token === null && q.buyer_status_basis === "tax_profile") {
    out.push("buyer_status_basis tax_profile without a TaxProfile in the request");
  }
  if (q.resource !== req.resource) out.push("resource differs from the request");
  if (q.options.length !== req.options.length) out.push("quote must cover every requested option");
  return out;
}

// ---------- Lifecycle (audit P0-05) ----------

export type QuoteEvent = "validate" | "issue" | "bind" | "consume" | "expire" | "void";
export interface QuoteLifecycle {
  readonly state: QuoteState;
  readonly uses: number;
}

const TERMINAL: ReadonlySet<QuoteState> = new Set(["consumed", "expired", "voided"]);

export function nextQuoteState(
  current: QuoteLifecycle,
  event: QuoteEvent,
  quote: Pick<Quote, "use_policy" | "max_uses" | "expires_at">,
  now: Date,
): { ok: true; next: QuoteLifecycle } | { ok: false; reason: string } {
  const { state, uses } = current;
  const go = (s: QuoteState, u = uses) => ({ ok: true as const, next: { state: s, uses: u } });
  const no = (reason: string) => ({ ok: false as const, reason });
  if (TERMINAL.has(state)) return no(`quote is ${state}`);
  if (event === "void") return go("voided");
  switch (state) {
    case "created":
      return event === "validate" ? go("validated") : no(`cannot ${event} a created quote`);
    case "validated":
      return event === "issue" ? go("issued") : no(`cannot ${event} a validated quote`);
    case "issued":
      if (event === "expire") return go("expired");
      if (event === "bind")
        return now.getTime() > Date.parse(quote.expires_at) ? no("expired") : go("bound", 1);
      return no(`cannot ${event} an issued quote`);
    case "bound":
      if (event === "consume") return go("consumed");
      if (event === "bind") {
        if (quote.use_policy !== "multi_use") return no("already_bound");
        if (uses >= (quote.max_uses ?? 1)) return no("already_bound");
        if (now.getTime() > Date.parse(quote.expires_at)) return no("expired");
        return go("bound", uses + 1);
      }
      return no(`cannot ${event} a bound quote`);
    default:
      return no(`quote is ${state}`);
  }
}

// ---------- Final determination (distinct from a quote) ----------

export const TaxDetermination = z
  .object({
    determination_id: z.string().min(1),
    basis: z.literal("final"),
    quote_id: z.string().nullable(),
    payment_ref: z.string().nullable(),
    supply_id: z.string().nullable(),
    supersedes_id: z.string().nullable(),
    status: z.enum(["final", "needs_review", "pending_validation"]),
    jurisdiction: z.string().min(2),
    mechanism: Mechanism,
    vat_category: z.enum(VAT_CATEGORY_CODES),
    exemption_reason_code: z.enum(VATEX_CODES).nullable(),
    tax: TaxSide,
    review_reasons: z.array(z.string()),
    determined_at: DateTime,
  })
  .strict();
export type TaxDetermination = z.infer<typeof TaxDetermination>;

// ---------- Bind ----------

export const QuoteBindRequest = z
  .object({
    quote: z.string().min(1),
    option_index: z.number().int().min(0),
    payment: z
      .object({
        protocol: z.literal("x402"),
        network: ChainId,
        transaction: z.string().min(1),
        asset_id: AssetId,
        amount_atomic: AtomicValue,
        payer: AccountId,
        pay_to: AccountId,
        settled_at: DateTime,
      })
      .strict(),
  })
  .strict();
export type QuoteBindRequest = z.infer<typeof QuoteBindRequest>;

export const QuoteBindOutcome = z.enum([
  "bound",
  "expired",
  "amount_mismatch",
  "asset_mismatch",
  "pay_to_mismatch",
  "already_bound",
  "snapshot_mismatch",
]);
export const QuoteBindResult = z
  .object({
    outcome: QuoteBindOutcome,
    quote_id: z.string(),
    /** For anything but `bound`, the payment still gets its own final determination. */
    determination_status: z.enum(["final", "needs_review"]),
    review_reasons: z.array(z.string()),
  })
  .strict();
export type QuoteBindResult = z.infer<typeof QuoteBindResult>;

/** Binds a verified quote to a settled payment (pure). */
export function bindQuote(
  quote: Quote,
  lifecycle: QuoteLifecycle,
  req: QuoteBindRequest,
  now: Date,
  currentFactsHash: string = quote.facts_snapshot_hash,
): { result: QuoteBindResult; next: QuoteLifecycle } {
  const res = (outcome: z.infer<typeof QuoteBindOutcome>, reason?: string) => ({
    result: {
      outcome,
      quote_id: quote.quote_id,
      determination_status: outcome === "bound" ? ("final" as const) : ("needs_review" as const),
      review_reasons: reason === undefined ? [] : [reason],
    },
    next: lifecycle,
  });
  const o = quote.options[req.option_index];
  if (o === undefined) return res("amount_mismatch", "QUOTE_OPTION_UNKNOWN");
  const p = req.payment;
  if (o.network !== p.network || o.payment.asset_id !== p.asset_id)
    return res("asset_mismatch", "QUOTE_ASSET_MISMATCH");
  if (o.pay_to !== p.pay_to) return res("pay_to_mismatch", "QUOTE_PAY_TO_MISMATCH");
  if (o.payment.amount_atomic !== p.amount_atomic)
    return res("amount_mismatch", "QUOTE_AMOUNT_MISMATCH");
  if (currentFactsHash !== quote.facts_snapshot_hash)
    return res("snapshot_mismatch", "QUOTE_SNAPSHOT_MISMATCH");
  const step = nextQuoteState(lifecycle, "bind", quote, now);
  if (!step.ok) {
    if (step.reason.includes("expired")) return res("expired", "QUOTE_EXPIRED");
    return res("already_bound", "QUOTE_REUSED");
  }
  return {
    result: {
      outcome: "bound",
      quote_id: quote.quote_id,
      determination_status: "final",
      review_reasons: [],
    },
    next: step.next,
  };
}
