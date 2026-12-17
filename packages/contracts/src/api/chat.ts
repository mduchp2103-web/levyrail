import { z } from "zod";
import { Currency, OutMicros, OutRfc3339, RequestMicros, Uuid } from "./common.js";

/**
 * Chat approval and alert settings (docs/api-spec-v1.md §4.15; docs/debut/f2-chat-approval-spec.md
 * §2, §5, §7). Every route is a session route of a person of the org: the user and the org come
 * from the session, never from a body (hard rule 2), so no request here names either. The provider
 * webhooks (`/internal/chat/*`) are not public and have no schema here.
 */

const Provider = z.enum(["telegram", "slack"]);

export const CreateChatLinkRequest = z.object({ provider: Provider }).strict();
export type CreateChatLinkRequest = z.infer<typeof CreateChatLinkRequest>;

/**
 * A one-time linking code: 10 characters of Crockford's base-32 alphabet, upper case, no `I`, `L`,
 * `O` or `U` (about 2^50). Shown once; the server keeps only an HMAC of it.
 */
export const ChatLink = z
  .object({
    code: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{10}$/),
    expires_at: OutRfc3339,
  })
  .strict();
export type ChatLink = z.infer<typeof ChatLink>;

/**
 * A chat identity of the caller. `destination_label` is the provider's handle as the dashboard
 * shows it; the provider's own ids and any token stay on the server.
 */
export const ChatIdentity = z
  .object({
    id: Uuid,
    provider: Provider,
    destination_label: z.string().min(1).max(64),
    /**
     * The chat the provider delivers to (for Telegram the private chat id, what a `telegram`
     * alert destination takes once live). The caller's own identities only; absent from a server
     * that predates it.
     */
    destination: z
      .string()
      .regex(/^[!-~]{1,128}$/)
      .optional(),
    state: z.enum(["pending", "live", "revoked"]),
    linked_at: OutRfc3339,
    revoked_at: OutRfc3339.nullable(),
  })
  .strict()
  .refine((i) => (i.state === "revoked") === (i.revoked_at !== null), {
    message: "revoked_at is set exactly when the identity is revoked",
    path: ["revoked_at"],
  });
export type ChatIdentity = z.infer<typeof ChatIdentity>;

export const ChatIdentityList = z.object({ identities: z.array(ChatIdentity).max(20) }).strict();
export type ChatIdentityList = z.infer<typeof ChatIdentityList>;

/** Events a destination can receive. `approval_pending` is not one: prompts go to identities. */
const ALERT_EVENTS = ["anomaly_alert", "kill_switch_on", "verification_mismatch"] as const;
const AlertEvent = z.enum(ALERT_EVENTS);
/**
 * ADR-027 §2.1, §2.4 item 1 (`planned`): `weekly_report`, the weekly e-mail, for an `email`
 * destination only. An answer may hold it before a request may send it: the request accepts it
 * when the database does (C1's migration and C2's route), so no client meets a value it cannot
 * read, and no request reaches a database that refuses it.
 */
const AnswerAlertEvent = z.enum([...ALERT_EVENTS, "weekly_report"]);

/**
 * The form of a destination for its channel; whether it is one the org may use (a live identity's
 * chat, a channel of the org's own Slack installation, a verified address) is the server's check,
 * answered with the same `400 validation_failed`.
 */
const DESTINATION: Record<"telegram" | "slack" | "email", z.ZodType<string>> = {
  /** A Telegram chat id: a non-zero integer, negative for a group. */
  telegram: z.string().regex(/^-?[1-9][0-9]{0,19}$/),
  /** A Slack conversation id. */
  slack: z.string().regex(/^[CG][A-Z0-9]{8,20}$/),
  email: z.email().max(254),
};

const eventList = <T extends z.ZodType<string>>(event: T, max: number) =>
  z
    .array(event)
    .min(1)
    .max(max)
    .refine((e) => new Set(e).size === e.length, { message: "each event at most once" });
const destinationBase = {
  channel: z.enum(["telegram", "slack", "email"]),
  destination: z.string().max(254),
  enabled: z.boolean(),
};
const destinationFits = (d: { channel: keyof typeof DESTINATION; destination: string }) =>
  DESTINATION[d.channel].safeParse(d.destination).success;
const FITS = { message: "not a destination of this channel", path: ["destination"] };
/** ADR-027 §2.1: the weekly e-mail goes to an `email` destination only. */
const eventsFit = (d: { channel: keyof typeof DESTINATION; events: readonly string[] }) =>
  d.channel === "email" || !d.events.includes("weekly_report");
const EVENTS_FIT = { message: "weekly_report is for an email destination only", path: ["events"] };

const RequestDestination = z
  .object({ ...destinationBase, events: eventList(AlertEvent, 3) })
  .strict()
  .refine(destinationFits, FITS);
const AnswerDestination = z
  .object({ id: Uuid, ...destinationBase, events: eventList(AnswerAlertEvent, 4) })
  .strict()
  .refine(destinationFits, FITS)
  .refine(eventsFit, EVENTS_FIT);

/**
 * `PUT /v1/notifications/settings`: the whole object. Chat delivery is off by default and
 * `chat_ceiling` `null` is no ceiling (F2 D1). The ceiling bounds the declared estimate in its own
 * currency only: an estimate in another currency is above it (hard rule 1).
 */
export const PutNotificationSettingsRequest = z
  .object({
    chat_enabled: z.boolean(),
    chat_ceiling: z
      .object({ amount_micros: RequestMicros, currency: Currency })
      .strict()
      .nullable(),
    destinations: z.array(RequestDestination).max(20),
  })
  .strict();
export type PutNotificationSettingsRequest = z.infer<typeof PutNotificationSettingsRequest>;

export const NotificationSettings = z
  .object({
    chat_enabled: z.boolean(),
    chat_ceiling: z.object({ amount_micros: OutMicros, currency: Currency }).strict().nullable(),
    destinations: z.array(AnswerDestination).max(20),
  })
  .strict();
export type NotificationSettings = z.infer<typeof NotificationSettings>;

export const CreateEmailCheckRequest = z.object({ email: z.email().max(254) }).strict();
export type CreateEmailCheckRequest = z.infer<typeof CreateEmailCheckRequest>;

/** `202`: the link went to the address; the token is never in an answer. */
export const EmailCheckAccepted = z.object({ expires_at: OutRfc3339 }).strict();
export type EmailCheckAccepted = z.infer<typeof EmailCheckAccepted>;

/**
 * `POST /v1/notifications/email-checks/confirm`: the token from the link's fragment, in the body,
 * single use (32 random bytes, base64url without padding). Opening the link verifies nothing.
 */
export const ConfirmEmailCheckRequest = z
  .object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
  .strict();
export type ConfirmEmailCheckRequest = z.infer<typeof ConfirmEmailCheckRequest>;

export const EmailCheckResult = z.object({ state: z.literal("verified") }).strict();
export type EmailCheckResult = z.infer<typeof EmailCheckResult>;
