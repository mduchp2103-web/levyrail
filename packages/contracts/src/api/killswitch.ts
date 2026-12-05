import { z } from "zod";
import { OutRfc3339, Uuid, freeText } from "./common.js";

/**
 * The org and api-key kill switch (docs/api-spec-v1.md §4.6; ADR-008 §2.5). The global switch has
 * no public route, and a tenant sees only whether it is on, never the operator's reason.
 */
const KillSwitchState = z.enum(["on", "off"]);

/**
 * `api_key_id` names the key for the `api_key` scope and is absent (or null, as an answer
 * shows it) for `org`, so a client can send back what it read.
 */
export const SetKillSwitchRequest = z
  .object({
    scope: z.enum(["org", "api_key"]),
    api_key_id: Uuid.nullable().optional().meta({
      description:
        "The key to switch. Required when `scope` is `api_key` (the server answers 400 validation_failed without it); absent or null when `scope` is `org`.",
    }),
    state: KillSwitchState,
    reason: freeText(500),
  })
  .strict()
  .refine((r) => (r.scope === "api_key") === (r.api_key_id != null), {
    message: "api_key_id is required for the api_key scope and refused for org",
    path: ["api_key_id"],
  });
export type SetKillSwitchRequest = z.infer<typeof SetKillSwitchRequest>;

export const KillSwitchRecord = z
  .object({
    scope: z.enum(["org", "api_key"]),
    api_key_id: Uuid.nullable(),
    state: KillSwitchState,
    reason: z.string(),
    occurred_at: OutRfc3339,
  })
  .strict()
  .refine((r) => (r.scope === "api_key") === (r.api_key_id !== null), {
    message: "api_key_id is set exactly for the api_key scope",
    path: ["api_key_id"],
  });
export type KillSwitchRecord = z.infer<typeof KillSwitchRecord>;

/**
 * Who set a switch (ADR-008 §2.5a): `set_by` is `person` or `system` (a plain string whose documented values may grow) and,
 * for `system`, `rule` is the anomaly rule that did it. Both are absent on an `off` switch that
 * never had a row; a rule is named only for a switch the system set. Never the reason text.
 */
const WHO = {
  set_by: z.string().min(1).max(32).nullable().optional(),
  rule: z.string().min(1).max(64).nullable().optional(),
};
const ruleOnlyForSystem = (s: {
  set_by?: string | null | undefined;
  rule?: string | null | undefined;
}) => s.rule == null || s.set_by === "system";
const RULE_MESSAGE = {
  message: "a rule is named only for a switch the system set",
  path: ["rule"],
};

/** `since` is the time of the latest row; an `on` switch always has one. */
const SwitchOf = z
  .object({ state: KillSwitchState, since: OutRfc3339.nullable(), ...WHO })
  .strict()
  .refine((s) => s.state === "off" || s.since !== null, {
    message: "an on switch has a time",
    path: ["since"],
  })
  .refine(ruleOnlyForSystem, RULE_MESSAGE);

export const KillSwitchStatus = z
  .object({
    org: SwitchOf,
    api_keys: z.array(
      z
        .object({ api_key_id: Uuid, state: KillSwitchState, since: OutRfc3339, ...WHO })
        .strict()
        .refine(ruleOnlyForSystem, RULE_MESSAGE),
    ),
    global: z.object({ state: KillSwitchState }).strict(),
  })
  .strict();
export type KillSwitchStatus = z.infer<typeof KillSwitchStatus>;
