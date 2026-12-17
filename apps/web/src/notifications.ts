/**
 * Notification settings and the e-mail check (docs/api-spec-v1.md §4.15; F2 spec §5). Paths and
 * shapes come from `generated/openapi.ts`. Kept apart from `LevyrailApi` so the screens that do not
 * read these settings need no fake of them.
 */
import { parseDecimal, toDecimalString } from "@levyrail/money";
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";
import { fillPath } from "./levyrail-api.js";

type Schemas = components["schemas"];
export type NotificationSettings = Schemas["NotificationSettings"];
export type NotificationSettingsInput = Schemas["PutNotificationSettingsRequest"];
export type Destination = NotificationSettingsInput["destinations"][number];
export type AlertEvent = Destination["events"][number];
export type EmailCheckAccepted = Schemas["EmailCheckAccepted"];
export type ChatLink = Schemas["ChatLink"];
export type ChatIdentity = Schemas["ChatIdentity"];

/** The events a destination can receive, in the order the page shows them. */
export const ALERT_EVENTS: readonly (readonly [AlertEvent, string])[] = [
  ["anomaly_alert", "Unusual activity"],
  ["kill_switch_on", "Kill switch turned on"],
  ["verification_mismatch", "Verification mismatch"],
];

/**
 * The weekly report (ADR-027 §2.1, AC-S1): an event of `email` destinations only, not an alert.
 * The cast stands until the contract's `AlertEvent` gains the value (ADR-027 §2.4, step 1).
 */
export const WEEKLY_REPORT = "weekly_report" as AlertEvent;
export const WEEKLY_WORDS =
  "Counts and costs of the previous week, sent every Monday, with the name of this client. No agent names, hosts or rows.";

/**
 * Offered only when the build flag `VITE_WEEKLY_REPORT` is "1": until every level accepts the
 * value (ADR-027 §2.4), a save with it would be refused. Read on each call, not at import.
 */
export const weeklyOn = (): boolean => import.meta.env.VITE_WEEKLY_REPORT === "1";

/**
 * A destination's events with one turned on or off: the alerts in the page's order, then the weekly
 * report, then any value this page does not know, kept as it was (never dropped by an edit).
 */
export function toggleEvent(
  events: readonly AlertEvent[],
  event: AlertEvent,
  on: boolean,
): AlertEvent[] {
  const order: readonly AlertEvent[] = [...ALERT_EVENTS.map(([e]) => e), WEEKLY_REPORT];
  const set = new Set(events);
  if (on) set.add(event);
  else set.delete(event);
  return [...order.filter((e) => set.has(e)), ...[...set].filter((e) => !order.includes(e))];
}

/**
 * After a refusal (ADR-027 AC-S2): each destination's weekly report back to its saved value; a
 * destination that was not saved has it off. The rest of the draft is kept.
 */
export function weeklyAsSaved<D extends Destination>(
  destinations: readonly D[],
  saved: readonly Destination[],
): D[] {
  return destinations.map((d) => {
    const was = saved.find((s) => s.channel === d.channel && s.destination === d.destination);
    const on = was?.events.includes(WEEKLY_REPORT) ?? false;
    return { ...d, events: toggleEvent(d.events, WEEKLY_REPORT, on) };
  });
}

export interface NotificationsApi {
  getNotificationSettings(): Promise<NotificationSettings>;
  /** The whole object replaces the settings; a lost answer is not sent again by the page. */
  putNotificationSettings(body: NotificationSettingsInput): Promise<NotificationSettings>;
  /** Sends a link to the address; not idempotent (each call is an e-mail), never repeated. */
  createEmailCheck(email: string): Promise<EmailCheckAccepted>;
}

/** The caller's own chat accounts (F2 spec §2): link, list, confirm, revoke. */
export interface ChatApi {
  /** Shown once; not idempotent, never repeated by the page. */
  createChatLink(): Promise<ChatLink>;
  listChatIdentities(): Promise<{ identities: ChatIdentity[] }>;
  confirmChatIdentity(id: string): Promise<ChatIdentity>;
  revokeChatIdentity(id: string): Promise<ChatIdentity>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export function createNotificationsApi(client: ApiClient): NotificationsApi {
  return {
    getNotificationSettings: () => client.request("GET", route("/v1/notifications/settings")),
    putNotificationSettings: (body) =>
      client.request("PUT", route("/v1/notifications/settings"), body),
    createEmailCheck: (email) =>
      client.request("POST", route("/v1/notifications/email-checks"), { email }),
  };
}

export function createChatApi(client: ApiClient): ChatApi {
  return {
    createChatLink: () => client.request("POST", route("/v1/chat/links"), { provider: "telegram" }),
    listChatIdentities: () => client.request("GET", route("/v1/chat/identities")),
    confirmChatIdentity: (id) =>
      client.request("POST", fillPath(route("/v1/chat/identities/{id}/confirm"), { id })),
    revokeChatIdentity: (id) =>
      client.request("DELETE", fillPath(route("/v1/chat/identities/{id}"), { id })),
  };
}

/** The largest amount the API accepts in a request: a signed 64-bit integer of micro-units. */
export const MAX_MICROS = 9_223_372_036_854_775_807n;

/**
 * "12.5" → "12500000" (hard rule 1: bigint only, never `number`). Null when the text is not a
 * non-negative amount with at most six decimals, or is above what the API accepts.
 */
export function toMicros(text: string): string | null {
  const t = text.trim();
  if (!/^[0-9]{1,19}(\.[0-9]{1,6})?$/.test(t)) return null;
  const micros = BigInt(toDecimalString(parseDecimal(t), 6).replace(".", ""));
  return micros <= MAX_MICROS ? micros.toString() : null;
}
