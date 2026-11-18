import { z } from "zod";
import { AccountId, AssetId, AtomicValue, ChainId } from "./numbers.js";

/**
 * What a seller's middleware does when it has no usable quote (audit P0-03).
 * There is no fail-open: no rule → block. `gross_fallback` charges the seller's own
 * declared tax-inclusive price, never the net price, and never computes or rounds anything.
 */
const Match = z
  .object({
    jurisdiction: z.union([z.string().regex(/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/), z.literal("*")]),
    buyer_type: z.enum(["b2c", "b2b", "unknown", "*"]),
    supply_type: z.string().min(1),
  })
  .strict();

const GrossPrice = z
  .object({
    network: ChainId,
    asset_id: AssetId,
    pay_to: AccountId,
    /** Tax-inclusive price the seller charges in a fallback, smallest unit. */
    amount_atomic: AtomicValue,
    /** The seller's normal net price, smallest unit (to prove gross > net for consumers). */
    net_atomic: AtomicValue,
  })
  .strict();

const BlockRule = z.object({ match: Match, action: z.literal("block") }).strict();
const GrossRule = z
  .object({
    match: Match,
    action: z.literal("gross_fallback"),
    gross_prices: z.array(GrossPrice).min(1),
    approved_by: z.string().min(1),
    approved_at: z.iso.datetime({ offset: true }),
    risk_limit: z
      .object({
        max_count_per_day: z.number().int().min(1),
        /** Per asset: most that may be charged per day in fallback, smallest unit. */
        max_total_per_day: z
          .array(z.object({ asset_id: AssetId, amount_atomic: AtomicValue }).strict())
          .min(1),
      })
      .strict(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const consumers = r.match.buyer_type !== "b2b";
    r.gross_prices.forEach((p, i) => {
      if (consumers && BigInt(p.amount_atomic) <= BigInt(p.net_atomic)) {
        ctx.addIssue({
          code: "custom",
          path: ["gross_prices", i, "amount_atomic"],
          message: "a fallback that may reach consumers must charge more than the net price",
        });
      }
    });
  });

export const FallbackRule = z.union([BlockRule, GrossRule]);
export type FallbackRule = z.infer<typeof FallbackRule>;

export const FallbackPolicy = z
  .object({ policy_ref: z.string().min(1), rules: z.array(FallbackRule) })
  .strict();
export type FallbackPolicy = z.infer<typeof FallbackPolicy>;

export interface FallbackContext {
  /** Buyer's jurisdiction if known (from evidence), else null: only "*" rules match. */
  readonly jurisdiction: string | null;
  readonly buyer_type: "b2c" | "b2b" | "unknown";
  readonly supply_type: string;
}

/** Why there is no usable quote. */
export const FALLBACK_SITUATIONS = {
  levyrail_timeout: "policy",
  levyrail_unreachable: "policy",
  levyrail_5xx: "policy",
  quote_pending_validation: "policy",
  quote_needs_review: "policy",
  quote_unsupported: "policy",
  /** Safety cases: never a fallback. */
  quote_signature_invalid: "block",
  jwks_unavailable: "block",
} as const;
export type FallbackSituation = keyof typeof FALLBACK_SITUATIONS;

export type FallbackDecision =
  | { action: "block"; situation: FallbackSituation }
  | { action: "gross_fallback"; situation: FallbackSituation; rule: z.infer<typeof GrossRule> };

/** First matching rule decides; no matching rule, or a safety situation → block. */
export function decideFallback(
  policy: FallbackPolicy | null,
  situation: FallbackSituation,
  ctx: FallbackContext,
): FallbackDecision {
  if (FALLBACK_SITUATIONS[situation] === "block" || policy === null)
    return { action: "block", situation };
  const rule = policy.rules.find(
    (r) =>
      (r.match.jurisdiction === "*" || r.match.jurisdiction === ctx.jurisdiction) &&
      (r.match.buyer_type === "*" || r.match.buyer_type === ctx.buyer_type) &&
      (r.match.supply_type === "*" || r.match.supply_type === ctx.supply_type),
  );
  if (rule === undefined || rule.action === "block") return { action: "block", situation };
  return { action: "gross_fallback", situation, rule };
}

export const QuoteOutcome = z.enum(["bound", "gross_fallback", "blocked", "not_used"]);
export type QuoteOutcome = z.infer<typeof QuoteOutcome>;
