// ADR-028 §2.2, §2.3 (docs/api-spec-v1.md §4.19): the body a receiver gets, `levyrail.webhook.v1`,
// and the rule that names each event. Thin on purpose: ids and states only, never a payload,
// content, host, URL other than the receipt's, cost, person, agent, note or error text. Each type
// is a strict schema, so a field cannot be added by accident (AC-B1). A webhook is a notification,
// never evidence and never a receipt (hard rule 6).
import { z } from "zod";
import { OutRfc3339, Uuid } from "./common.js";
import { ActionTypeName } from "./delegated.js";
import { WebhookEventId, type WebhookDeliveryType } from "./webhook-endpoints.js";

export const WEBHOOK_BODY_SCHEMA = "levyrail.webhook.v1";
/** §2.3: a body is at most 4 KiB, as UTF-8 bytes. */
export const WEBHOOK_BODY_MAX_BYTES = 4096;

/** The prefix of each type's event id (§2.2); the prefix has no `.`. */
export const WEBHOOK_EVENT_ID_PREFIX = {
  "action.approval_requested": "approval",
  "action.authorization": "authorization",
  "action.execution": "execution",
  "action.verification": "verification",
  "action.verification_mismatch": "mismatch",
  "kill_switch.changed": "kill_switch",
  "webhook.ping": "ping",
} as const satisfies Record<WebhookDeliveryType, string>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The event id of §2.2: the type's prefix, a colon, the id of the row that caused the event (the
 * action for an approval or a mismatch, the action event for the other action types, the switch
 * row for a kill switch, a fresh UUID for a ping). A kill switch also carries the org id, so one
 * global switch gives each org its own id. Deterministic: the same row gives the same id, so the
 * outbox stores one event once.
 */
export function webhookEventId(type: WebhookDeliveryType, rowId: string, orgId?: string): string {
  if (!UUID.test(rowId)) throw new RangeError("rowId must be a lower-case UUID");
  const kill = type === "kill_switch.changed";
  if (kill !== (orgId !== undefined))
    throw new RangeError("an org id goes with kill_switch.changed, and only with it");
  if (orgId !== undefined && !UUID.test(orgId))
    throw new RangeError("orgId must be a lower-case UUID");
  return `${WEBHOOK_EVENT_ID_PREFIX[type]}:${rowId}${orgId === undefined ? "" : `:${orgId}`}`;
}

/**
 * The dashboard address of the receipt (§2.3): https with no userinfo, query or fragment, or
 * `http://localhost` (development), at most 512 characters. Checked on the raw text too: `https://h/x?` parses to an empty
 * query and `https://@h/x` to an empty user.
 */
export const WebhookReceiptUrl = z
  .string()
  // (the app's address and `/actions/<id>/receipt`; the bound keeps a body under 4 KiB)
  .max(512)
  .refine((v) => {
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      return false;
    }
    const local = u.protocol === "http:" && u.hostname === "localhost";
    return (u.protocol === "https:" || local) && !/[?#@]/.test(v);
  }, "an https address with no user, query or fragment");

const base = <T extends WebhookDeliveryType>(type: T) => ({
  schema: z.literal(WEBHOOK_BODY_SCHEMA),
  id: WebhookEventId,
  type: z.literal(type),
  occurred_at: OutRfc3339,
});
const action = <T extends WebhookDeliveryType, S extends readonly [string, ...string[]]>(
  type: T,
  states: S,
) =>
  z
    .object({
      ...base(type),
      action_id: Uuid,
      action_type: ActionTypeName,
      state: z.enum(states),
      receipt_url: WebhookReceiptUrl,
    })
    .strict();

export const WebhookApprovalRequested = action("action.approval_requested", ["PENDING"]);
export const WebhookAuthorization = action("action.authorization", [
  "AUTHORIZED",
  "DENIED",
  "REJECTED",
  "EXPIRED",
  "CANCELLED",
  "INVALIDATED",
]);
export const WebhookExecution = action("action.execution", ["SUCCEEDED", "FAILED", "UNKNOWN"]);
export const WebhookVerification = action("action.verification", ["VERIFIED", "FAILED", "UNKNOWN"]);
/** The closed id of a verifier check that failed: never its value or a text. */
const CheckId = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const WebhookVerificationMismatch = z
  .object({
    ...base("action.verification_mismatch"),
    action_id: Uuid,
    claimed_by: z.enum(["report", "dispatch"]),
    failed_checks: z
      .array(CheckId)
      .min(1)
      // (32 checks of 64 characters keep the body under 4 KiB)
      .max(32)
      .refine((l) => new Set(l).size === l.length, { message: "each check once" }),
    receipt_url: WebhookReceiptUrl,
  })
  .strict();
export const WebhookKillSwitchChanged = z
  .object({
    ...base("kill_switch.changed"),
    kill_switch_id: Uuid,
    scope: z.enum(["org", "api_key", "global"]),
    state: z.enum(["on", "off"]),
  })
  .strict();
export const WebhookPing = z.object(base("webhook.ping")).strict();

/**
 * Any body of v1, by `type`. The id's prefix must be the type's (§2.2), and the id names the
 * action for an approval or a mismatch, and the switch for a kill switch.
 */
export const WebhookBody = z
  .discriminatedUnion("type", [
    WebhookApprovalRequested,
    WebhookAuthorization,
    WebhookExecution,
    WebhookVerification,
    WebhookVerificationMismatch,
    WebhookKillSwitchChanged,
    WebhookPing,
  ])
  .refine((b) => b.id.startsWith(`${WEBHOOK_EVENT_ID_PREFIX[b.type]}:`), {
    message: "the id's prefix is the type's",
    path: ["id"],
  })
  .refine(
    (b) =>
      b.type === "action.approval_requested" || b.type === "action.verification_mismatch"
        ? b.id.endsWith(`:${b.action_id}`)
        : b.type === "kill_switch.changed"
          ? b.id.split(":")[1] === b.kill_switch_id
          : true,
    { message: "the id names the row of the event", path: ["id"] },
  );
export type WebhookBody = z.infer<typeof WebhookBody>;
