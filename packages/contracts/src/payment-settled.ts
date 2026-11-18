import { z } from "zod";
import { AccountId, AtomicAmount, ChainId } from "./numbers.js";
import { QuoteOutcome } from "./fallback.js";
import { levyrailEvent } from "./events.js";

const Country = z
  .string()
  .regex(/^[A-Z]{2}$/)
  .nullable();

/** `data` of `com.levyrail.payment.settled` for x402 (V2.1 Appendix A, corrected). */
export const PaymentSettledData = z
  .object({
    protocol: z
      .object({ name: z.literal("x402"), version: z.literal(2), scheme: z.string() })
      .strict(),
    payment: z
      .object({
        amount: AtomicAmount,
        network: ChainId,
        payer: AccountId.nullable(),
        payee: AccountId,
        transaction_ref: z
          .object({
            tx_hash: z.string().min(1),
            log_index: z.number().int().min(0).nullable(),
            finality_state: z.enum(["submitted", "confirmed", "finalized"]),
          })
          .strict(),
      })
      .strict(),
    quote_id: z.string().nullable(),
    option_index: z.number().int().min(0).nullable(),
    tax_profile_applied: z.boolean(),
    quote_outcome: QuoteOutcome,
    commercial_context: z.object({ resource: z.string().nullable() }).strict(),
    /** Unverified evidence; never an IP address. */
    evidence: z
      .object({
        ip_country: Country,
        declared_country: Country,
        declared_tax_id: z.string().nullable(),
      })
      .strict(),
    evidence_refs: z.array(z.string()),
  })
  .strict();
export type PaymentSettledData = z.infer<typeof PaymentSettledData>;

export const PaymentSettledEvent = levyrailEvent(PaymentSettledData);
export const PAYMENT_SETTLED = "com.levyrail.payment.settled";
