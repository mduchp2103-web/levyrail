import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "../db.js";
import { actions } from "../schema.js";
import type { UserPrincipal } from "./principals.js";
import { stopBeforeDispatch } from "./transitions.js";

/** The most actions one call cancels (the route asks again while `more` is true). */
export const CANCEL_KEY_ACTIONS_LIMIT = 200;

/**
 * L1-3: cancels, as a person of the key's org, the actions `apiKeyId` proposed that have not
 * started: pending, or authorized and not yet claimed by the worker. Each is an ordinary cancel
 * (blueprint §4.2) in its own savepoint: its event, its open jobs closed and its hold released.
 * An action the worker claimed in the meantime is left as it is. Run inside `withOrg` of
 * `principal.orgId`: a key of another org reaches nothing (the org filter and RLS).
 *
 * Returns how many were cancelled and whether more open actions of the key are left (at most
 * `limit` are looked at per call), so a caller repeats until `more` is false.
 */
export async function cancelOpenActionsOfKey(
  db: Db,
  principal: UserPrincipal,
  apiKeyId: string,
  now: Date,
  limit: number = CANCEL_KEY_ACTIONS_LIMIT,
): Promise<{ readonly cancelled: number; readonly more: boolean }> {
  const open = await db
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.orgId, principal.orgId),
        eq(actions.apiKeyId, apiKeyId),
        inArray(actions.authorizationStatus, ["PENDING", "AUTHORIZED"]),
        inArray(actions.executionStatus, ["NOT_STARTED", "QUEUED"]),
      ),
    )
    .orderBy(asc(actions.createdAt), asc(actions.id))
    .limit(limit + 1);
  let cancelled = 0;
  for (const a of open.slice(0, limit)) {
    const ok = await stopBeforeDispatch(
      db,
      principal.orgId,
      a.id,
      "CANCELLED",
      { kind: "user", id: principal.userId },
      "cancel",
      now,
      "the key that proposed it was revoked",
    );
    if (ok) cancelled++;
  }
  return { cancelled, more: open.length > limit };
}
