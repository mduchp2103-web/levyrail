import { z } from "zod";
import { EmailIn } from "./email.js";

/**
 * The public numbers and the plan reservation of ADR-022 (docs/api-spec-v1.md §6.6c). Both routes
 * take no credential and name no tenant: the numbers are one global daily snapshot, and a
 * reservation is not tenant data (ADR-022 §2.7). `planned` until their routes are served.
 */

const Count = z.number().int().nonnegative();

/** The start of a UTC day, as the snapshot stores it (ADR-022 §2.3). */
const UtcDayStart = z
  .string()
  .regex(/^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T00:00:00Z$/)
  // a day that exists: `2027-02-31` matches the pattern but is not a date
  .refine(
    (s) => {
      const t = Date.parse(s);
      return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s.slice(0, 10);
    },
    { message: "a calendar day that exists" },
  )
  .meta({ description: "The start of the UTC day of the snapshot, `YYYY-MM-DDT00:00:00Z`." });

/**
 * The four finished outcomes, side by side as plain counts (ADR-022 §2.2): no rate, no percentage
 * and no total. `failed` holds both `execution_failed` and `verification_failed` (ADR-016 §2.1).
 */
export const PublicOutcomeCounts = z
  .object({ verified: Count, failed: Count, unknown: Count, not_checked: Count })
  .strict();
export type PublicOutcomeCounts = z.infer<typeof PublicOutcomeCounts>;

/** The fields below the threshold of ten counted organisations: all `null` together (ADR-022 §2.3). */
const THRESHOLD_FIELDS = [
  "outcomes_all_time",
  "outcomes_30d",
  "organizations_with_verified_action",
  "chain_verified_payments",
  "signed_receipts",
] as const;

/**
 * `GET /public/metrics` (ADR-022 §2): the newest daily snapshot, every key always present. "Not
 * measured yet" is `null`, never `0`; `outcomes_30d` is `null` as one object. The three outcome
 * fields are measured together (one threshold), and when they are `null` the other two are too.
 * `chain_verified_payments` and `signed_receipts` may also be `null` on their own (no table yet, or
 * fewer than three organisations with a passed mainnet check).
 */
export const PublicMetricsResponse = z
  .object({
    as_of: UtcDayStart,
    outcomes_all_time: PublicOutcomeCounts.nullable(),
    outcomes_30d: PublicOutcomeCounts.nullable(),
    organizations_with_verified_action: Count.nullable(),
    chain_verified_payments: Count.nullable(),
    signed_receipts: Count.nullable(),
  })
  .strict()
  .meta({
    description:
      "Below ten counted organisations all five counts are null; otherwise the three outcome fields are set, and `chain_verified_payments` and `signed_receipts` may be null on their own (spec §6.6c).",
  })
  .refine(
    (m) => {
      const below = m.outcomes_all_time === null;
      if (below) return THRESHOLD_FIELDS.every((k) => m[k] === null);
      return m.outcomes_30d !== null && m.organizations_with_verified_action !== null;
    },
    { message: "below the threshold every counted field is null; above it the outcomes are set" },
  );
export type PublicMetricsResponse = z.infer<typeof PublicMetricsResponse>;

/** The plans one may reserve: placeholders until their names are approved (ADR-022 §4, §7). */
export const RESERVABLE_PLANS = ["plan_1", "plan_2", "plan_3"] as const;

/**
 * The ids of the consent wording and privacy text a submitter was shown (ADR-022 §4): a closed
 * list in the repo; an unknown id is `400 validation_failed`. Each id names one text:
 * `plan-reservation-v1` is the approved consent sentence and privacy section (maintainer decision
 * of 17/12, ADR-022 §7). The placeholder `plan-reservation-v0` of ADR-022 §4 left the list once the
 * form sent v1 (#1600, #1584); a stored row that names it keeps its value.
 */
export const CONSENT_TEXT_VERSIONS = ["plan-reservation-v1"] as const;
/** The format `reserve_plan` checks in the database (ADR-022 §2.7); every listed id matches it. */
export const CONSENT_TEXT_VERSION_FORMAT = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * `POST /public/plan-reservations` (ADR-022 §4): not a payment, nothing is charged or promised.
 * Closed: no free-text field. `consented_at` is the server's clock, never the body's.
 */
export const PlanReservationRequest = z
  .object({
    email: EmailIn,
    plan: z.enum(RESERVABLE_PLANS),
    clients: z.number().int().min(1).max(1000),
    consent: z.literal(true),
    consent_text_version: z.enum(CONSENT_TEXT_VERSIONS),
    // Any string, as `turnstile_token` of spec §6.2: the human check decides (`400 turnstile_failed`).
    human_check: z.string(),
  })
  .strict();
export type PlanReservationRequest = z.infer<typeof PlanReservationRequest>;

/** `202`, the same empty object for a new and for a known address (ADR-022 §4). */
export const PlanReservationAccepted = z.object({}).strict();
export type PlanReservationAccepted = z.infer<typeof PlanReservationAccepted>;
