/**
 * Notification settings and the e-mail check (docs/api-spec-v1.md §4.15; F2 spec §5). Paths and
 * shapes come from `generated/openapi.ts`. Kept apart from `LevyrailApi` so the screens that do not
 * read these settings need no fake of them.
 */
import { parseDecimal, toDecimalString } from "@levyrail/money";
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

type Schemas = components["schemas"];
export type NotificationSettings = Schemas["NotificationSettings"];
export type NotificationSettingsInput = Schemas["PutNotificationSettingsRequest"];
export type Destination = NotificationSettingsInput["destinations"][number];
export type AlertEvent = Destination["events"][number];
export type EmailCheckAccepted = Schemas["EmailCheckAccepted"];

/** The events a destination can receive, in the order the page shows them. */
export const ALERT_EVENTS: readonly (readonly [AlertEvent, string])[] = [
  ["anomaly_alert", "Unusual activity"],
  ["kill_switch_on", "Kill switch turned on"],
  ["verification_mismatch", "Verification mismatch"],
];

export interface NotificationsApi {
  getNotificationSettings(): Promise<NotificationSettings>;
  /** The whole object replaces the settings; a lost answer is not sent again by the page. */
  putNotificationSettings(body: NotificationSettingsInput): Promise<NotificationSettings>;
  /** Sends a link to the address; not idempotent (each call is an e-mail), never repeated. */
  createEmailCheck(email: string): Promise<EmailCheckAccepted>;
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

/** The largest amount the API accepts in a request: a signed 64-bit integer of micro-units. */
const MAX_MICROS = 9_223_372_036_854_775_807n;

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
