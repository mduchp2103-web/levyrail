// Whether approvals go to chat, their ceiling, and where alerts go (docs/api-spec-v1.md §4.15; F2
// spec §5, D1): two session routes of a person of the org. The org and the actor come from the
// session, never from the request (hard rule 2). The ceiling is an amount of ONE currency, a string
// in and out and `bigint` between (hard rule 1). Which destinations the org may use is the
// database's check (`set_notification_settings`), which also records the settings event of every
// write in the same transaction (hard rule 3).
import { NotificationSettings, PutNotificationSettingsRequest } from "@levyrail/contracts/api";
import {
  type NotificationSettingsRow,
  readNotificationSettings,
  withOrg,
  writeNotificationSettings,
} from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, readBounded } from "./actions.js";
import { signedInPerson } from "./person-session.js";

/** 20 destinations of at most 254 characters with three events each fit well below this. */
const MAX_BODY = 16 * 1024;

function body(s: NotificationSettingsRow): NotificationSettings {
  const out = NotificationSettings.safeParse({
    chat_enabled: s.chatEnabled,
    chat_ceiling:
      s.chatCeiling === null
        ? null
        : {
            amount_micros: s.chatCeiling.amountMicros.toString(),
            currency: s.chatCeiling.currency,
          },
    destinations: s.destinations.map((d) => ({
      id: d.id,
      channel: d.channel,
      destination: d.destination,
      events: d.events,
      enabled: d.enabled,
    })),
  });
  // The answer must match its contract: a mismatch is an error, never a wrong body.
  if (!out.success) throw new Error("the notification settings do not match their contract");
  return out.data;
}

/** The database stores an address in lower case: two spellings of one address are one destination. */
const sameKey = (d: { channel: string; destination: string }) =>
  `${d.channel}\u0000${d.channel === "email" ? d.destination.toLowerCase() : d.destination}`;

export function registerNotificationSettingsRoutes(app: Hono<Env>, deps: ApiDeps): void {
  app.get("/v1/notifications/settings", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: false });
    if (state instanceof Response) return state;
    if (Object.keys(c.req.queries()).length > 0)
      return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
    const settings = await withOrg(deps.db, state.session.orgId, readNotificationSettings);
    return c.json(body(settings), 200);
  });

  app.put("/v1/notifications/settings", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: true });
    if (state instanceof Response) return state;
    // ADR-017 §2.2: saving the notification settings needs `admin`, read before the body (spec §6.3b).
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    const { orgId, userId } = state.session;

    const tooLarge = () => problemResponse(c, "validation_failed", { detail: "body too large" });
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY) return tooLarge();
    const raw = await readBounded(c.req.raw, MAX_BODY);
    if (raw === null) return tooLarge();
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const input = checkBody(PutNotificationSettingsRequest, json);
    if (input instanceof Response) return input;
    if (new Set(input.destinations.map(sameKey)).size !== input.destinations.length)
      return problemResponse(c, "validation_failed", { detail: "the same destination twice" });

    const written = await withOrg(deps.db, orgId, (tx) =>
      writeNotificationSettings(tx, {
        userId,
        chatEnabled: input.chat_enabled,
        chatCeiling:
          input.chat_ceiling === null
            ? null
            : {
                amountMicros: BigInt(input.chat_ceiling.amount_micros),
                currency: input.chat_ceiling.currency,
              },
        destinations: input.destinations.map((d) => ({
          channel: d.channel,
          destination: d.destination,
          events: d.events,
          enabled: d.enabled,
        })),
      }),
    );
    // One answer whatever the reason (§4.15): which identities or addresses exist is not told.
    if (written === "invalid_destination")
      return problemResponse(c, "validation_failed", {
        detail: "a destination this organization may not use",
      });
    return c.json(body(written), 200);
  });
}
