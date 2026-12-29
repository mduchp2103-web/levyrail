// The clients of an agency's session (ADR-005 §12, ADR-005a §8; migration 0089). A session is
// bound to exactly one client org; a person chooses another client of the same account by
// replacing the session. Every function takes the session's credential (its id and the hex
// SHA-256 of the cookie's secret) and the database resolves the person from it: no function
// takes a person, an org of the caller or an e-mail address (hard rule 2).
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

const rows = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

export interface SessionCredential {
  readonly sessionId: string;
  /** Hex SHA-256 of the cookie's secret part. */
  readonly secretHash: string;
}

export interface SessionClient {
  readonly orgId: string;
  readonly name: string;
  /** The client this session is bound to. */
  readonly current: boolean;
}

/**
 * The clients this session may choose, ordered by name then id: the client orgs of the account
 * of the session's org where the session's person has a user. Never another account's client,
 * the account org itself, or a client where the person has no user.
 * `invalid_session`: unknown id or secret, revoked, expired, person deleted (answer `401`).
 * `locked`: the session's org is locked (`403 account_locked`).
 * A read: call it as its own statement on the app pool, like `resolveSession`.
 */
export async function listSessionClients(
  db: Db,
  s: SessionCredential,
): Promise<readonly SessionClient[] | "invalid_session" | "locked"> {
  const got = await rows<{
    status: string;
    org_id: string | null;
    name: string | null;
    current: boolean | null;
  }>(
    db,
    sql`select status, org_id, name, current from list_session_clients(${s.sessionId}::uuid, ${s.secretHash})`,
  );
  const clients: SessionClient[] = [];
  for (const r of got) {
    if (r.status === "invalid_session" || r.status === "locked") return r.status;
    if (r.status !== "ok" || r.org_id === null || r.name === null || r.current === null)
      throw new Error("list_session_clients returned an unreadable row");
    clients.push({ orgId: r.org_id, name: r.name, current: r.current });
  }
  return clients;
}

export type SwitchSessionClientResult =
  | {
      readonly kind: "switched";
      /** The new session: the old one is revoked in the same transaction. */
      readonly sessionId: string;
      readonly orgId: string;
      readonly userId: string;
      readonly personId: string;
      /** The OLD session's expiry: a switch is not a renewal (ADR-005 §12 item 4). */
      readonly expiresAt: Date;
    }
  | { readonly kind: "not_found" }
  | { readonly kind: "invalid_session" }
  | { readonly kind: "locked" };

/**
 * Replaces the session by one bound to `clientOrgId` (ADR-005 §12 items 3 to 7): the old session
 * is revoked, the new one is created for the person's user in that client with the old expiry,
 * and `session_client_switched` is appended, in one transaction.
 * `not_found` is the one answer for every client the session may not choose (another account's,
 * one where the person has no user, an unknown id): answer the generic `404`.
 * `locked`: the session's org or the target is locked. Nothing is written unless `switched`.
 *
 * Auth pool only (`levyrail_auth`), as its own statement. `newSecretHash` is the hash of a new
 * random secret (it must differ from the old one); `ipHmac` the HMAC of the request's IP.
 * `clientOrgId` must already be a uuid: a malformed id is a database error, not `not_found`.
 */
export async function switchSessionClient(
  db: Db,
  s: SessionCredential & {
    readonly clientOrgId: string;
    readonly newSecretHash: string;
    readonly ipHmac: string;
  },
): Promise<SwitchSessionClientResult> {
  const [r] = await rows<{
    outcome: string;
    session_id: string | null;
    org_id: string | null;
    user_id: string | null;
    person_id: string | null;
    expires_at: Date | string | null;
  }>(
    db,
    sql`select outcome, session_id, org_id, user_id, person_id, expires_at
          from switch_session_client(${s.sessionId}::uuid, ${s.secretHash}, ${s.clientOrgId}::uuid,
            ${s.newSecretHash}, ${s.ipHmac})`,
  );
  if (r === undefined) throw new Error("switch_session_client returned no row");
  if (r.outcome === "not_found" || r.outcome === "invalid_session" || r.outcome === "locked")
    return { kind: r.outcome };
  // ADR-041 §3: a session that never passed the second step, into an account that requires it.
  // Nothing was written; until the route answers 403 sign_in_again it is answered as a dead session.
  if (r.outcome === "sign_in_again") return { kind: "invalid_session" };
  const expiresAt = new Date(r.expires_at ?? Number.NaN);
  if (
    r.outcome !== "switched" ||
    r.session_id === null ||
    r.org_id === null ||
    r.user_id === null ||
    r.person_id === null ||
    Number.isNaN(expiresAt.getTime())
  )
    throw new Error("switch_session_client returned an unreadable row");
  return {
    kind: "switched",
    sessionId: r.session_id,
    orgId: r.org_id,
    userId: r.user_id,
    personId: r.person_id,
    expiresAt,
  };
}

export type AddClientOrgResult =
  | { readonly kind: "added"; readonly orgId: string; readonly name: string }
  /** The key already added this client: answer `200` with the same body; nothing was written. */
  | { readonly kind: "replayed"; readonly orgId: string; readonly name: string }
  /** The key is in use with another fingerprint: `409 idempotency_key_mismatch`. */
  | { readonly kind: "idempotency_conflict" }
  | { readonly kind: "limit_reached" }
  /** The person does not hold the account (ADR-017 §2.5): `403 not_account_holder`. */
  | { readonly kind: "not_account_holder" }
  | { readonly kind: "invalid_session" }
  | { readonly kind: "locked" };

/**
 * Adds a client org to the account of the session (ADR-005 §12 items 9 and 10): exactly what
 * sign-up makes for a client (the org, the person's user, the budget, the default policy, the
 * agent) plus `client_added`, in one transaction. It does not switch.
 * `limit_reached`: the account has `maxClients` client orgs already; the count is taken under a
 * row lock on the account org. `not_account_holder`: the session's person is not the holder of the
 * account, or it has none; a repeated key is answered before this. `locked`: the session's org or the account is locked.
 * Nothing is written unless `added`.
 *
 * `idempotencyKey` (the header, 1 to 255 printable ASCII characters) and `fingerprint` (SHA-256
 * hex of the stable input) are kept by the function itself, in the transaction that makes the
 * org, scoped to the account and this route: the route keeps no idempotency row of its own. The
 * same key again is `replayed` (also after a switch, also at the limit); with another
 * fingerprint it is `idempotency_conflict`.
 *
 * Auth pool only (`levyrail_auth`), as its own statement. `name` is the body's only field, after
 * the route's own checks (1 to 80 characters, one line, NFC); `maxClients`, `budgetCurrency` and
 * `budgetLimitMicros` are the server's configuration, never the request's.
 */
export async function addClientOrg(
  db: Db,
  s: SessionCredential & {
    readonly name: string;
    readonly maxClients: number;
    readonly budgetCurrency: string;
    readonly budgetLimitMicros: bigint;
    readonly idempotencyKey: string;
    readonly fingerprint: string;
  },
): Promise<AddClientOrgResult> {
  if (!Number.isInteger(s.maxClients)) throw new RangeError("maxClients is an integer");
  const [r] = await rows<{ outcome: string; org_id: string | null; name: string | null }>(
    db,
    sql`select outcome, org_id, name
          from add_client_org(${s.sessionId}::uuid, ${s.secretHash}, ${s.name}, ${s.maxClients},
            ${s.budgetCurrency}, ${s.budgetLimitMicros.toString()}::numeric,
            ${s.idempotencyKey}, ${s.fingerprint})`,
  );
  if (r === undefined) throw new Error("add_client_org returned no row");
  if (
    r.outcome === "limit_reached" ||
    r.outcome === "not_account_holder" ||
    r.outcome === "invalid_session" ||
    r.outcome === "locked" ||
    r.outcome === "idempotency_conflict"
  )
    return { kind: r.outcome };
  if ((r.outcome !== "added" && r.outcome !== "replayed") || r.org_id === null || r.name === null)
    throw new Error("add_client_org returned an unreadable row");
  return { kind: r.outcome, orgId: r.org_id, name: r.name };
}
