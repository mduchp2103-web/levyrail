import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import type { MemberRole } from "../schema.js";
import { memberRole } from "./roles.js";

const rows = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

const date = (v: Date | string): Date => {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error("resolve_session returned an unreadable row");
  return d;
};

export interface ResolvedSession {
  readonly orgId: string;
  readonly userId: string;
  readonly personId: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  /** Not revoked, not expired, person not deleted: decided on the database clock. */
  readonly active: boolean;
  /**
   * The role of the session's user in the session's org (ADR-017 §2.1), read with the session
   * on every request: no cache across requests, so a lowered role applies to the next one.
   */
  readonly role: MemberRole;
  /**
   * Present (and true) only when the session's org is locked by the operator (ADR-005 §2.4):
   * the caller answers `403 account_locked`. Read with the session, on every request.
   */
  readonly locked?: true;
}

/**
 * Reads the session of a request's cookie (ADR-005 §2.3), before any tenant context exists.
 *
 * `secretHash` is the hex SHA-256 of the cookie's secret part. The database returns a row only
 * when the id and the hash both match; `null` means "no such session" and is answered `401`
 * exactly like a session that is not `active`. Use `active`, never the API's own clock. The
 * tenant scope of the request is `orgId` of this row, never anything the request says.
 *
 * Call it as its own statement on the pool (READ COMMITTED): inside an older REPEATABLE READ
 * snapshot it would not see a revocation committed since. `id` must already be a uuid (the
 * cookie's signature is checked first); a malformed id is a database error, not `null`.
 */
export async function resolveSession(
  db: Db,
  id: string,
  secretHash: string,
): Promise<ResolvedSession | null> {
  const [r] = await rows<{
    org_id: string;
    user_id: string;
    person_id: string;
    created_at: Date | string;
    expires_at: Date | string;
    revoked_at: Date | string | null;
    active: boolean;
    role: string | null;
    locked: unknown;
  }>(
    db,
    // One statement, two functions: `session_locked` (0043) is separate because the row of
    // `resolve_session` is pinned; it takes the same credential.
    sql`select r.org_id, r.user_id, r.person_id, r.created_at, r.expires_at, r.revoked_at, r.active, r.role, session_locked(${id}::uuid, ${secretHash}) as locked from resolve_session(${id}::uuid, ${secretHash}) r`,
  );
  if (r === undefined) return null;
  return {
    orgId: r.org_id,
    userId: r.user_id,
    personId: r.person_id,
    createdAt: date(r.created_at),
    expiresAt: date(r.expires_at),
    revokedAt: r.revoked_at === null ? null : date(r.revoked_at),
    active: r.active,
    role: memberRole(r.role),
    // Anything but a plain `false` counts as locked: an unreadable answer must not unlock.
    ...(r.locked === false ? {} : { locked: true as const }),
  };
}

/**
 * The e-mail address of the person of an active session, for `GET /v1/session` (#191). Same
 * credential as `resolveSession` (id and hash of the secret). `null` for anything that is not an
 * active session on the database clock: wrong hash, unknown id, expired, revoked, person deleted.
 * Call it as its own statement on the pool (READ COMMITTED) like `resolveSession`: inside an older
 * REPEATABLE READ snapshot it would not see a revocation committed since. A `null` after an
 * active `resolveSession` means the session ended in between and is answered `401`. `id` must
 * already be a uuid (the cookie's signature is checked first); a malformed id is a database
 * error, not `null`.
 */
export async function sessionEmail(db: Db, id: string, secretHash: string): Promise<string | null> {
  const [r] = await rows<{ email: string | null }>(
    db,
    sql`select session_email(${id}::uuid, ${secretHash}) as email`,
  );
  return r?.email ?? null;
}

/**
 * Ends a session of the org of this transaction and records `signed_out` with it. Run it under
 * `withOrg(orgId of the resolved session)`. False when there was nothing to end (unknown id,
 * another org's session, already revoked): the sign-out route answers `204` either way.
 * `withOrg` only, never `withOrgSnapshot`: under REPEATABLE READ a concurrent sign-out raises
 * SQLSTATE 40001 instead of returning false.
 */
export async function revokeSession(tx: Db, id: string): Promise<boolean> {
  const [r] = await rows<{ revoked: boolean }>(
    tx,
    sql`select revoke_session(${id}::uuid) as revoked`,
  );
  return r?.revoked === true;
}
