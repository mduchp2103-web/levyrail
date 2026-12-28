import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { sqlStateOf } from "../receipt-signer.js";
import { actions } from "../schema.js";
import type { UserPrincipal } from "./principals.js";
import { stopBeforeDispatch } from "./transitions.js";

/** The most actions one call looks at (the caller asks again with `next`). */
export const CANCEL_KEY_ACTIONS_LIMIT = 50;

/**
 * Where a call left off: the last action it looked at, in (created_at, id) order. `createdAt` is
 * the column's exact stamp as text (UTC, microseconds): a JS Date keeps only milliseconds, so the
 * last row would compare as still after the cursor and come back (R7-C7-2). Pass back only the
 * `next` a call returned: the stamp is cast as it is, so a route that takes a cursor from a
 * client validates it first (as `list.ts` does).
 */
export interface CancelKeyCursor {
  readonly createdAt: string;
  readonly id: string;
}

export interface CancelKeyActionsResult {
  /** How many of the actions looked at were cancelled. */
  readonly cancelled: number;
  /**
   * The actions looked at and NOT cancelled: claimed by the worker, decided or given a token in
   * the meantime, or still locked when the caller's `lock_timeout` ran out. They may still be dispatched; the caller reports them (they are not retried).
   */
  readonly skipped: readonly string[];
  /** Null: every open action of the key was looked at. Otherwise the cursor for the next call. */
  readonly next: CancelKeyCursor | null;
}

/**
 * SQLSTATEs of a race with another writer on one action (a decision, an execution token, the
 * worker's claim), and `55P03`, a lock wait that ran out under the caller's `lock_timeout`
 * (ADR-005 §19): that action is skipped, its savepoint rolled back, the rest go on. `57014`, the
 * statement's own limit, is not here: it ends the call.
 */
const RACE = new Set(["40001", "40P01", "23514", "55P03"]);

/**
 * L1-3: cancels, as a person of the key's org, the actions `apiKeyId` proposed that have not
 * started: pending, or authorized and not yet claimed by the worker. Each is an ordinary cancel
 * (blueprint §4.2, as `cancelAction`): its event, its open jobs closed and its hold released, in
 * its own savepoint of the caller's transaction. The locks of the cancelled actions are held until
 * the caller commits, so a call looks at most `limit` actions, oldest first, after `after`.
 *
 * An action already claimed, or one that loses a race to another writer, is skipped and named in
 * `skipped`; it is never retried here. Run inside `withOrg` of `principal.orgId`: a key of another
 * org reaches nothing (the org filter and RLS). The caller checks the person's role; it is best
 * run in its own transaction, after the key's revocation has committed.
 *
 * A person's undo copies the key of the action it undoes (ADR-020) but is that person's request:
 * an action with a `proposed_by_user_id` is never looked at (ADR-005 §19).
 *
 * Not covered: actions dispatching or with an execution token (they end by report or expiry), and
 * older actions with no `api_key_id`.
 */
export async function cancelOpenActionsOfKey(
  db: Db,
  principal: UserPrincipal,
  apiKeyId: string,
  now: Date,
  o: { readonly limit?: number; readonly after?: CancelKeyCursor } = {},
): Promise<CancelKeyActionsResult> {
  const limit = o.limit ?? CANCEL_KEY_ACTIONS_LIMIT;
  const after = o.after;
  const open = await db
    .select({
      id: actions.id,
      createdAt: sql<string>`(${actions.createdAt} AT TIME ZONE 'UTC')::text || '+00'`,
    })
    .from(actions)
    .where(
      and(
        eq(actions.orgId, principal.orgId),
        eq(actions.apiKeyId, apiKeyId),
        isNull(actions.proposedByUserId),
        inArray(actions.authorizationStatus, ["PENDING", "AUTHORIZED"]),
        inArray(actions.executionStatus, ["NOT_STARTED", "QUEUED"]),
        after === undefined
          ? undefined
          : sql`(${actions.createdAt}, ${actions.id}) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`,
      ),
    )
    .orderBy(asc(actions.createdAt), asc(actions.id))
    .limit(limit + 1);
  const batch = open.slice(0, limit);
  let cancelled = 0;
  const skipped: string[] = [];
  for (const a of batch) {
    let ok: boolean;
    try {
      ok = await stopBeforeDispatch(
        db,
        principal.orgId,
        a.id,
        "CANCELLED",
        { kind: "user", id: principal.userId },
        "cancel",
        now,
        "the key that proposed it was revoked",
      );
    } catch (e) {
      if (!RACE.has(sqlStateOf(e) ?? "")) throw e;
      ok = false;
    }
    if (ok) cancelled++;
    else skipped.push(a.id);
  }
  const last = batch.at(-1);
  return {
    cancelled,
    skipped,
    next:
      open.length > limit && last !== undefined ? { createdAt: last.createdAt, id: last.id } : null,
  };
}
