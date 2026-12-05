import { z } from "zod";
import { Currency, OutMicros, OutRfc3339, Uuid } from "./common.js";

/**
 * Anomaly alerts and their settings (docs/api-spec-v1.md §4.6a; docs/debut/f4-anomaly-kill-switch-
 * spec.md). An alert holds counts and ids only: no payload, no reason text of the customer, no
 * secret. Money is an integer string of micro-units (hard rule 1); a count is a plain integer.
 */

/** The switch an alert turned on, if it did: `global` is never set by the system. */
const AlertSwitch = z
  .object({ scope: z.enum(["org", "api_key"]), api_key_id: Uuid.nullable() })
  .strict()
  .refine((s) => (s.scope === "api_key") === (s.api_key_id !== null), {
    message: "api_key_id is set exactly for the api_key scope",
    path: ["api_key_id"],
  });

export const AnomalyAlert = z
  .object({
    id: Uuid,
    /**
     * A plain string whose documented values may grow: `spend_rate`, `failure_burst` and `overage`
     * today. A client treats a rule it does not know as "an alert" and never fails on it.
     */
    rule: z.string().min(1).max(64),
    recorded_at: OutRfc3339,
    window_start: OutRfc3339,
    window_end: OutRfc3339,
    /** What was counted: actions (`failure_burst`), a percentage (`spend_rate`), operations. */
    observed: z.number().int().min(0),
    threshold: z.number().int().min(1),
    /** The key the burst was counted for (`failure_burst`); null for a budget rule. */
    api_key_id: Uuid.nullable(),
    /** The budget a budget rule was counted on, with its currency; null for `failure_burst`. */
    budget: z.object({ budget_id: Uuid, currency: Currency }).strict().nullable(),
    /** `spend_rate` only: the exact figures the comparison used (integer strings, never numbers). */
    spend: z.object({ observed_micros: OutMicros, limit_micros: OutMicros }).strict().nullable(),
    /** The switch this alert turned on; null when it only alerted or a switch was already on. */
    kill_switch: AlertSwitch.nullable(),
  })
  .strict()
  .superRefine((a, ctx) => {
    const bad = (path: string, message: string): void => {
      ctx.addIssue({ code: "custom", path: [path], message });
    };
    if (a.rule === "failure_burst") {
      if (a.api_key_id === null) bad("api_key_id", "a failure burst names its key");
      if (a.budget !== null) bad("budget", "a failure burst has no budget");
      if (a.spend !== null) bad("spend", "only spend_rate carries micro-units");
    } else if (a.rule === "spend_rate" || a.rule === "overage") {
      if (a.budget === null) bad("budget", "a budget rule names its budget");
      if (a.api_key_id !== null) bad("api_key_id", "a budget rule has no key");
      if (a.rule === "spend_rate" && a.spend === null)
        bad("spend", "spend_rate carries its figures");
      if (a.rule === "overage" && a.spend !== null)
        bad("spend", "only spend_rate carries micro-units");
    }
  });
export type AnomalyAlert = z.infer<typeof AnomalyAlert>;

/** Newest first, at most 100, no cursor: `more` says rows exist beyond the page. */
export const AnomalyAlertList = z
  .object({ data: z.array(AnomalyAlert).max(100), more: z.boolean() })
  .strict();
export type AnomalyAlertList = z.infer<typeof AnomalyAlertList>;

const AutoSwitch = z.enum(["on", "off"]);
const Source = z.enum(["default", "set"]);
const SpendThreshold = z.number().int().min(1).max(100);
const BurstThreshold = z.number().int().min(1).max(1000);

/** The effective values, defaults applied on the server; `source` says where each came from. */
export const AnomalySettings = z
  .object({
    spend_rate: z
      .object({
        enabled: z.boolean(),
        threshold: SpendThreshold,
        auto_switch: AutoSwitch,
        source: Source,
      })
      .strict(),
    failure_burst: z
      .object({
        enabled: z.boolean(),
        threshold: BurstThreshold,
        auto_switch: AutoSwitch,
        source: Source,
      })
      .strict(),
    /** `overage` only alerts: it has no threshold and never switches. */
    overage: z.object({ enabled: z.boolean(), source: Source }).strict(),
    /** When a person last saved the settings; null while every value is a default. */
    updated_at: OutRfc3339.nullable(),
  })
  .strict();
export type AnomalySettings = z.infer<typeof AnomalySettings>;

/** The whole object, as a person saved it: the last save wins (spec §4.6a). */
export const SetAnomalySettingsRequest = z
  .object({
    spend_rate: z
      .object({ enabled: z.boolean(), threshold: SpendThreshold, auto_switch: AutoSwitch })
      .strict(),
    failure_burst: z
      .object({ enabled: z.boolean(), threshold: BurstThreshold, auto_switch: AutoSwitch })
      .strict(),
    overage: z.object({ enabled: z.boolean() }).strict(),
  })
  .strict();
export type SetAnomalySettingsRequest = z.infer<typeof SetAnomalySettingsRequest>;
