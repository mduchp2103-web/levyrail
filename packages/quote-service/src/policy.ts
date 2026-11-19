import { z } from "zod";

/**
 * What Levyrail needs to know about the seller to build facts: the value of the seller's
 * `quote_policy` tax setting. Without it a quote is `unsupported` (SELLER_QUOTE_POLICY_MISSING):
 * nothing about the seller is guessed.
 */
export const QuotePolicy = z
  .object({
    establishment_country: z.string().regex(/^[A-Z]{2}$/),
    other_establishments: z.array(z.string().regex(/^[A-Z]{2}$/)).default([]),
    vat_id: z.string().min(1).nullable().default(null),
    /** Seller's own statement whether the supply is an electronically supplied service. */
    ess_classification: z.enum(["ess", "not_ess", "unknown"]),
    ess_evidence_ref: z.string().min(1).nullable().default(null),
    ttl_seconds: z.number().int().min(30).max(3600).default(300),
    use_policy: z.enum(["single_use", "multi_use"]).default("single_use"),
    max_uses: z.number().int().min(2).nullable().default(null),
    invoice_policy: z
      .enum(["per_transaction", "periodic_summary", "none"])
      .default("per_transaction"),
  })
  .strict()
  .refine((p) => (p.use_policy === "multi_use") === (p.max_uses !== null), {
    message: "max_uses is required for multi_use and must be null for single_use",
  });
export type QuotePolicy = z.infer<typeof QuotePolicy>;

export const FxMethod = z
  .object({
    method: z.enum(["default", "ecb_elected", "income_tax_method"]),
    elected_from: z.iso.date().nullable(),
  })
  .strict();

export const DestinationElection = z
  .object({ elected: z.boolean(), from: z.iso.datetime({ offset: true }).nullable() })
  .strict();
