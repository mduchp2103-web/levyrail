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

/** `since` is the time of the latest row; an `on` switch always has one. */
const SwitchOf = z
  .object({ state: KillSwitchState, since: OutRfc3339.nullable() })
  .strict()
  .refine((s) => s.state === "off" || s.since !== null, {
    message: "an on switch has a time",
    path: ["since"],
  });

export const KillSwitchStatus = z
  .object({
    org: SwitchOf,
    api_keys: z.array(
      z.object({ api_key_id: Uuid, state: KillSwitchState, since: OutRfc3339 }).strict(),
    ),
    global: z.object({ state: KillSwitchState }).strict(),
  })
  .strict();
export type KillSwitchStatus = z.infer<typeof KillSwitchStatus>;
