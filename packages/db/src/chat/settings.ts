import { asc, desc, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import {
  type AlertEvent,
  type NotificationChannel,
  notificationDestinations,
  notificationSettings,
  notificationSettingsEvents,
} from "../schema.js";

/**
 * Chat delivery and alert destinations of an org, and the e-mail check that makes an address a
 * destination (f2 spec §5 and §6, api-spec §4.15, migration 0075). Everything here runs inside
 * `withOrg` of a dashboard session; the org is the session's, never an argument (hard rule 2).
 */
export interface NotificationDestination {
  readonly id: string;
  readonly channel: NotificationChannel;
  readonly destination: string;
  readonly events: AlertEvent[];
  readonly enabled: boolean;
}

export interface NotificationSettingsRow {
  /** Off until a person of the org turns it on. */
  readonly chatEnabled: boolean;
  /** An amount of ONE currency in micro-units, or null: no ceiling. */
  readonly chatCeiling: { readonly amountMicros: bigint; readonly currency: string } | null;
  readonly destinations: NotificationDestination[];
}

const one = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T | undefined> => {
  const result: unknown = await db.execute(query);
  return (Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows)[0];
};

/** The org of the session only: an agency does not read its clients' settings here. */
const OWN_ORG = (col: unknown) => sql`${col} = app_current_org_id()`;

/** The settings of the session's org; an org that never wrote any has chat off and no ceiling. */
export async function readNotificationSettings(tx: Db): Promise<NotificationSettingsRow> {
  const [s] = await tx
    .select()
    .from(notificationSettings)
    .where(OWN_ORG(notificationSettings.orgId));
  const rows = await tx
    .select()
    .from(notificationDestinations)
    .where(OWN_ORG(notificationDestinations.orgId))
    .orderBy(asc(notificationDestinations.createdAt), asc(notificationDestinations.id));
  return {
    chatEnabled: s?.chatEnabled ?? false,
    chatCeiling:
      s?.chatCeilingMicros != null && s.chatCeilingCurrency != null
        ? { amountMicros: s.chatCeilingMicros, currency: s.chatCeilingCurrency }
        : null,
    destinations: rows.map((d) => ({
      id: d.id,
      channel: d.channel as NotificationChannel,
      destination: d.destination,
      events: d.events as AlertEvent[],
      enabled: d.enabled,
    })),
  };
}

/**
 * Replaces the settings as a whole and records one settings event. `invalid_destination`: a
 * destination the org may not use (a Telegram chat that is not a live identity's, an address
 * that is not verified, any Slack channel for now); nothing was written and the route answers
 * the same `400 validation_failed` whatever the reason. A malformed request throws.
 */
export async function writeNotificationSettings(
  tx: Db,
  w: {
    readonly userId: string;
    readonly chatEnabled: boolean;
    readonly chatCeiling: { readonly amountMicros: bigint; readonly currency: string } | null;
    readonly destinations: readonly Omit<NotificationDestination, "id">[];
  },
): Promise<NotificationSettingsRow | "invalid_destination"> {
  const destinations = JSON.stringify(
    w.destinations.map((d) => ({
      channel: d.channel,
      destination: d.destination,
      events: d.events,
      enabled: d.enabled,
    })),
  );
  const row = await one<{ outcome: "ok" | "invalid_destination" }>(
    tx,
    sql`select set_notification_settings(${w.userId}::uuid, ${w.chatEnabled},
          ${w.chatCeiling === null ? null : w.chatCeiling.amountMicros.toString()}::bigint,
          ${w.chatCeiling?.currency ?? null}, ${destinations}::jsonb) as outcome`,
  );
  if (row === undefined) throw new Error("set_notification_settings returned no row");
  return row.outcome === "ok" ? readNotificationSettings(tx) : "invalid_destination";
}

/**
 * Stores a check of `email` for the user. `tokenHash` is the hex SHA-256 of the token; the
 * route sends the link only after `expiresAt` came back. `rateLimited`: 5 per user per hour or
 * 20 per org per day; `too_many_open`: the user has three open checks.
 */
export async function startEmailCheck(
  tx: Db,
  c: {
    readonly userId: string;
    readonly email: string;
    readonly tokenHash: string;
    /** 1 to 86400. */
    readonly ttlSeconds: number;
  },
): Promise<
  | { readonly expiresAt: Date }
  | "too_many_open"
  | { readonly rateLimited: { readonly retryAfterSeconds: number } }
> {
  const row = await one<{
    outcome: "started" | "too_many_open" | "rate_limited";
    expires_at: string | Date | null;
    retry_after_seconds: number | null;
  }>(
    tx,
    sql`select outcome, expires_at, retry_after_seconds
          from start_email_check(${c.userId}::uuid, ${c.email}, ${c.tokenHash},
                 make_interval(secs => ${c.ttlSeconds}))`,
  );
  if (row === undefined) throw new Error("start_email_check returned no row");
  if (row.outcome === "too_many_open") return "too_many_open";
  if (row.outcome === "rate_limited")
    return { rateLimited: { retryAfterSeconds: Number(row.retry_after_seconds) } };
  if (row.expires_at === null) throw new Error("start_email_check returned no expiry");
  return { expiresAt: new Date(row.expires_at) };
}

/** Uses a token once, for the org of the session. Any other token is `not_found`. */
export async function confirmEmailCheck(
  tx: Db,
  c: { readonly tokenHash: string },
): Promise<"verified" | "not_found"> {
  const row = await one<{ outcome: "verified" | "not_found" }>(
    tx,
    sql`select confirm_email_check(${c.tokenHash}) as outcome`,
  );
  if (row === undefined) throw new Error("confirm_email_check returned no row");
  return row.outcome;
}

export interface NotificationSettingsEvent {
  readonly id: string;
  readonly actorUserId: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly recordedAt: Date;
}

/** The settings events of the session's org, newest first; `limit` is 1 to 100. */
export async function listNotificationSettingsEvents(
  tx: Db,
  o: { readonly limit: number },
): Promise<NotificationSettingsEvent[]> {
  if (!Number.isInteger(o.limit) || o.limit < 1 || o.limit > 100)
    throw new RangeError("limit is 1 to 100");
  return tx
    .select({
      id: notificationSettingsEvents.id,
      actorUserId: notificationSettingsEvents.actorUserId,
      before: notificationSettingsEvents.before,
      after: notificationSettingsEvents.after,
      recordedAt: notificationSettingsEvents.recordedAt,
    })
    .from(notificationSettingsEvents)
    .where(OWN_ORG(notificationSettingsEvents.orgId))
    .orderBy(desc(notificationSettingsEvents.recordedAt), desc(notificationSettingsEvents.id))
    .limit(o.limit);
}
