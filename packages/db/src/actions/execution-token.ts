// LEV-012 S5 (migration 0052; docs/lev-012/spec.md §7; ADR-007 §2.3): issuing the execution
// token of a delegated action. The database stores the row and enforces the single issue; the
// caller (the API) builds the token string and its HMAC and passes only sha256(token).
// Everything runs inside the caller's transaction with the org already set (withOrg), under
// READ COMMITTED (the kill switch pass requires it) and with no other guarded insert in it.
// `issueExecutionTokenChecked` keeps that: on a wallet refusal the savepoint of the issue is rolled
// back (its switch pass and locks go with it) and only the stop to INVALIDATED is written after it.
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { withOrg } from "../tenancy.js";
import { lockAction, stopBeforeDispatch } from "./transitions.js";

export const EXECUTION_TOKEN_ERROR_CODES = [
  /** Unknown action, another tenant's, or a key that is not an agent key of the action's agent. */
  "action_not_found",
  /** A token exists and the idempotency key is another one. */
  "token_already_issued",
  /** Managed, not AUTHORIZED, expired, execution not NOT_STARTED, or no hold: see `detail`. */
  "action_not_executable",
  "kill_switch_active",
  /** `expiresAt` is not a whole second in (now, now + 600 s] on the database clock. */
  "token_lifetime",
  "hold_expired",
  "budget_blocked",
  "hold_not_reserved",
] as const;
export type ExecutionTokenErrorCode = (typeof EXECUTION_TOKEN_ERROR_CODES)[number];

export class ExecutionTokenError extends Error {
  constructor(
    readonly code: ExecutionTokenErrorCode,
    /** The state the database named, e.g. "authorization is PENDING". Safe to show to the caller's own tenant. */
    readonly detail: string,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "ExecutionTokenError";
  }
}

function asTokenError(e: unknown): unknown {
  for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
    const message = x.message;
    const code = EXECUTION_TOKEN_ERROR_CODES.find((c) => message.startsWith(`${c}:`));
    if (code !== undefined)
      return new ExecutionTokenError(code, message.slice(code.length + 1).trim(), { cause: e });
  }
  return e;
}

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};
const time = (v: string | Date): Date => new Date(v);
const timeOrNull = (v: string | Date | null): Date | null => (v === null ? null : new Date(v));

/** What a token is bound to (ADR-007 §2.3): the inputs of its MAC that the database holds. */
export interface ExecutionTokenBinding {
  actionId: string;
  orgId: string;
  snapshotHash: string;
  reservationId: string;
}

/**
 * The binding of a delegated action of the session's org, read before the token is built;
 * `null` when the action is unknown, another tenant's, not delegated or has no hold. All four
 * values are immutable, so reading them before `issueExecutionToken` takes its locks is safe.
 */
export async function readExecutionTokenBinding(
  tx: Db,
  actionId: string,
): Promise<ExecutionTokenBinding | null> {
  const [row] = await rowsOf<{
    action_id: string;
    org_id: string;
    snapshot_hash: string;
    reservation_id: string;
  }>(
    tx,
    sql`select a.id as action_id, a.org_id, a.snapshot_hash, cr.id as reservation_id
        from actions a
        join model_operations o on o.action_id = a.id and o.kind = 'action'
        join cost_reservations cr on cr.operation_id = o.id
        where a.id = ${actionId}::uuid and a.execution_mode = 'delegated'
          and a.org_id = app_current_org_id()`,
  );
  return row === undefined
    ? null
    : {
        actionId: row.action_id,
        orgId: row.org_id,
        snapshotHash: row.snapshot_hash,
        reservationId: row.reservation_id,
      };
}

export interface IssueExecutionTokenInput {
  actionId: string;
  /** The new token's id (part of the token string). Ignored on a replay. */
  tokenId: string;
  /** The agent key making the request, from the credential. */
  apiKeyId: string;
  kid: string;
  /** sha256 of the token string, lower-case hex. The token itself never reaches the database. */
  tokenHash: string;
  /** A whole second, at most 600 s ahead on the database clock. */
  expiresAt: Date;
  idempotencyKey: string;
}

/** The stored token row, without its hash. On a replay it is the row as it is now. */
export interface IssuedExecutionToken extends ExecutionTokenBinding {
  tokenId: string;
  kid: string;
  issuedAt: Date;
  expiresAt: Date;
  redeemedAt: Date | null;
  revokedAt: Date | null;
  /** True when the idempotency key matched the stored row: nothing was written. */
  replayed: boolean;
}

/**
 * `issue_execution_token`: in one transaction the token row, execution NOT_STARTED →
 * DISPATCHING (source `token`), the hold RESERVED → PENDING and the `token_expiry` job.
 * Throws {@link ExecutionTokenError}; the transaction is then aborted.
 */
export async function issueExecutionToken(
  tx: Db,
  input: IssueExecutionTokenInput,
): Promise<IssuedExecutionToken> {
  try {
    const [row] = await rowsOf<{
      token_id: string;
      action_id: string;
      org_id: string;
      snapshot_hash: string;
      reservation_id: string;
      kid: string;
      issued_at: string | Date;
      expires_at: string | Date;
      redeemed_at: string | Date | null;
      revoked_at: string | Date | null;
      replayed: boolean;
    }>(
      tx,
      sql`select * from issue_execution_token(${input.actionId}::uuid, ${input.tokenId}::uuid,
            ${input.apiKeyId}::uuid, ${input.kid}, ${input.tokenHash},
            ${input.expiresAt.toISOString()}::timestamptz, ${input.idempotencyKey})`,
    );
    if (row === undefined) throw new Error("issue_execution_token returned no row");
    return {
      tokenId: row.token_id,
      actionId: row.action_id,
      orgId: row.org_id,
      snapshotHash: row.snapshot_hash,
      reservationId: row.reservation_id,
      kid: row.kid,
      issuedAt: time(row.issued_at),
      expiresAt: time(row.expires_at),
      redeemedAt: timeOrNull(row.redeemed_at),
      revokedAt: timeOrNull(row.revoked_at),
      replayed: row.replayed,
    };
  } catch (e) {
    throw asTokenError(e);
  }
}

/** The token was refused and the action is now `INVALIDATED` with this reason (ADR-009 §2.4a). */
export interface ExecutionTokenRefused {
  readonly refused: "wallet_limit_changed";
}

/**
 * {@link issueExecutionToken} in its own transaction of `orgId`, for callers that serve
 * `x402.payment` actions: when the wallet's limits no longer allow the payment, the token is not
 * written, the action becomes `INVALIDATED` (both holds go back) and that is committed; the
 * caller answers `409 action_not_executable` with detail `wallet_limit_changed`. Every other
 * refusal throws {@link ExecutionTokenError} as before and nothing is written.
 */
export async function issueExecutionTokenChecked(
  db: Db,
  orgId: string,
  input: IssueExecutionTokenInput,
  now: Date,
): Promise<IssuedExecutionToken | ExecutionTokenRefused> {
  return withOrg(db, orgId, async (tx) => {
    // R6-14a: the action lock first, as a cancel takes it. A cancel that meets this request waits
    // for it and answers too_late from the committed DISPATCHING; this request, after a cancel,
    // meets the database's own refusal of a CANCELLED action, never a 40001.
    await lockAction(tx, input.actionId);
    try {
      // A savepoint: the refusal of the database's own check leaves the transaction usable.
      return await tx.transaction((sp) => issueExecutionToken(sp, input));
    } catch (e) {
      if (
        !(e instanceof ExecutionTokenError) ||
        e.code !== "action_not_executable" ||
        e.detail !== "wallet_limit_changed"
      )
        throw e;
      const stopped = await stopBeforeDispatch(
        tx,
        orgId,
        input.actionId,
        "INVALIDATED",
        { kind: "system" },
        "wallet",
        now,
        e.detail,
      );
      if (!stopped) throw e;
      return { refused: "wallet_limit_changed" };
    }
  });
}
