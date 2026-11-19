import { z } from "zod";

/**
 * A seller's election to tax its cross-border B2C telecommunications, broadcasting and
 * electronic services in the customer's Member State even below the EUR 10 000 threshold
 * (Directive 2006/112/EC Art. 59c(3); PL VAT Act Art. 28k ust. 4). How long the election binds
 * (at least two calendar years) is a legal rule: the tax engine reads it from the RulePack.
 */
export const EuB2cDestinationElection = z
  .object({
    elected: z.boolean(),
    /** Start of the election; null when not elected. */
    from: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict()
  .refine((e) => e.elected === (e.from !== null), {
    message: "from is set exactly when elected is true",
    path: ["from"],
  });
export type EuB2cDestinationElection = z.infer<typeof EuB2cDestinationElection>;

/**
 * How Levyrail issues quotes for a seller (Brief 12 v2). There is deliberately no fail-open
 * switch: what happens without a quote is the separate `fallback_policy`.
 */
export const QuotePolicy = z
  .object({
    use_policy: z.enum(["single_use", "multi_use"]),
    /** Uses allowed for `multi_use` (at least 2); null for `single_use`. */
    max_uses: z.number().int().min(2).nullable(),
    /** Validity of an issued quote, in seconds (1 second to 1 hour). */
    ttl_seconds: z.number().int().min(1).max(3600),
    /** Whether the seller's listed prices already include tax. */
    price_includes_tax: z.boolean(),
    /** Whether a buyer's TaxProfile is accepted (`LEVYRAIL-TAX-PROFILE`). */
    accepts_tax_profile: z.boolean(),
  })
  .strict()
  .refine((p) => (p.use_policy === "multi_use") === (p.max_uses !== null), {
    message: "max_uses is required for multi_use and must be null for single_use",
    path: ["max_uses"],
  });
export type QuotePolicy = z.infer<typeof QuotePolicy>;
