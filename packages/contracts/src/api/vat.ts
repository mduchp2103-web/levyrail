import { z } from "zod";
import { isCanonicalExact } from "../numbers.js";
import { OutRfc3339 } from "./common.js";

/**
 * VAT information (ADR-012; docs/debut/f7-vat-spec.md §2, §3): the facts an agent may give when it
 * proposes a delegated action, and the block a receipt carries after the action has settled. It is
 * information, not an invoice and not a tax position: the block says so itself (`note`). The facts
 * are part of the action's snapshot (hard rule 4) and never touch policy, approval, execution,
 * verification or cost.
 */

/** A country as the facts name it: two capital letters (the pure package refuses what is not one). */
const Country = z.string().regex(/^[A-Z]{2}$/);
/** The customer's VAT number with its VIES prefix (`EL` for Greece); the format check is the package's. */
const VatId = z.string().regex(/^[A-Z]{2}[0-9A-Z+*]{2,14}$/);
/** Micro-units (1e-6) of one currency, an integer string: never a number (hard rule 1). */
const InMicros = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);

/** `levyrail.vat_facts.v1`: the top-level `vat` object of a delegated propose body, closed. */
export const VatFacts = z
  .object({
    supply_kind: z.enum(["electronic_service", "other_service", "goods"]),
    supplier_country: Country,
    customer_country: Country,
    customer_territory: z.enum(["mainland", "special_territory", "unknown"]),
    /** `false` gives `needs_review`: a fixed establishment elsewhere takes part in the supply. */
    single_establishment: z.boolean(),
    customer_kind: z.enum(["business", "consumer"]),
    customer_vat_id: VatId.optional(),
    /** Default `unknown`. */
    small_supplier_threshold: z.enum(["applies", "does_not_apply", "unknown"]).optional(),
    /** Before VAT. Given with `currency`, or not at all. */
    net_amount: InMicros.optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
  })
  .strict()
  .refine((f) => (f.net_amount === undefined) === (f.currency === undefined), {
    message: "net_amount and currency are given together",
    path: ["currency"],
  });
export type VatFacts = z.infer<typeof VatFacts>;

/**
 * A tax value as an exact, non-negative string in its canonical form (`packages/contracts`
 * `numbers.ts`): `"230000.23"` or `"7/3"`, never `"230000.230"`, `"1e3"` or a JSON number.
 */
const NonNegativeExact = z
  .string()
  .max(200, { abort: true })
  .regex(/^(?:(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?|[1-9][0-9]*\/[1-9][0-9]*)$/, { abort: true })
  .refine(isCanonicalExact, { message: "must be in lowest terms / shortest decimal form" });

const OutDecimal = z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/);
const Code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

const ViesRecord = z
  .object({
    /** `valid`, `invalid`, `unavailable`, `invalid_format` or `not_supported`; an open set. */
    result: Code,
    checked_at: OutRfc3339,
    /** Null when Levyrail asked without a VAT number of its own: then there is none. */
    consultation_number: z.string().min(1).max(64).nullable(),
  })
  .strict();

/** The latest block of a settled action's VAT information. */
export const VatInfo = z
  .object({
    version: z.number().int().min(1),
    outcome: z.enum([
      "domestic",
      "reverse_charge",
      "taxed_in_customer_country",
      "taxed_in_supplier_country",
      "not_checked",
      "needs_review",
    ]),
    /** A closed code that says why; null when the outcome needs none. An open set. */
    reason: Code.nullable(),
    /** The row of the decision table (spec §3) that decided, 1 to 13. */
    rule_row: z.number().int().min(1).max(13),
    taxed_in: Country.nullable(),
    /** The standard rate, exact: a decimal string, never a number. */
    rate: OutDecimal.nullable(),
    /** Row 13 only: both candidate rates, as information. */
    candidate_rates: z
      .array(z.object({ country: Country, rate: OutDecimal }).strict())
      .max(2)
      .nullable(),
    /** As the facts gave them, or null. */
    net_amount: InMicros.nullable(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
    /**
     * The tax in micro-units of `currency` (`net_amount` × `rate`), exact and not rounded: a
     * canonical string, `"230000.23"` for 1000001 at 23 %. Null without an amount.
     */
    tax_exact: NonNegativeExact.nullable(),
    /** The same tax rounded once, for people to read only: never parse it. Null without an amount. */
    tax_display: z.string().min(1).max(200).nullable(),
    /** Null when VIES was not asked. */
    vies: ViesRecord.nullable(),
    rates_table: z
      .object({
        snapshot_id: z.string().min(1).max(64),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      })
      .strict(),
    /** The settlement time: a later version of the block keeps it. */
    as_of: OutRfc3339,
    /** A fixed code: `not_an_invoice`. An open set. */
    note: Code,
  })
  .strict();
export type VatInfo = z.infer<typeof VatInfo>;

/** The receipt's `vat`: the block, `{ status: "pending" }` between settlement and version 1, or null. */
export const ReceiptVat = z.union([VatInfo, z.object({ status: z.literal("pending") }).strict()]);
export type ReceiptVat = z.infer<typeof ReceiptVat>;
