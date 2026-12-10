// ADR-005 §2.11, api-spec §6.6 (migration 0097): the selection of an action's public receipt
// and the pre-tenant lookup of a public id. The tenant of the selection comes from the session
// (withOrg), never from an argument; the lookup runs with no org in the session.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/**
 * Why the database refused a selection. `action_not_found` is one answer for an unknown action
 * and another org's (an agency's client included).
 */
export const RECEIPT_PUBLICATION_ERROR_CODES = [
  "action_not_found",
  "sandbox_receipt_not_public",
  "not_publishable",
  "public_id_invalid",
] as const;
export type ReceiptPublicationErrorCode = (typeof RECEIPT_PUBLICATION_ERROR_CODES)[number];

export class ReceiptPublicationError extends Error {
  constructor(
    readonly code: ReceiptPublicationErrorCode,
    readonly detail: string,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "ReceiptPublicationError";
  }
}

/** A new public id: 16 random bytes in base64url (22 characters). */
export const newPublicReceiptId = (): string => randomBytes(16).toString("base64url");

export interface ReceiptPublicationInput {
  readonly actionId: string;
  /** The signed-in user, from the session; a user of exactly the session's org. */
  readonly userId: string;
  readonly public: boolean;
  /**
   * Used only when this call makes the receipt public (it was not). Default: a fresh one. An id
   * that was ever used is refused by the database (unique).
   */
  readonly publicId?: string;
}

/** The state that stands after the call, and the time of the row it rests on. */
export interface ReceiptPublicationState {
  readonly public: boolean;
  readonly publicId: string | null;
  /** Of the action's latest row; the database clock of the call when it has none. */
  readonly occurredAt: Date;
}

interface Row {
  is_public: boolean;
  public_id: string | null;
  at: string;
}

/**
 * Selects (`public: true`) or withdraws the public receipt of an action of the session's org.
 * Selecting what is already public and still eligible, or withdrawing what is not public, writes
 * nothing and returns the state that stands. Throws `ReceiptPublicationError`.
 */
export async function setReceiptPublication(
  tx: Db,
  r: ReceiptPublicationInput,
): Promise<ReceiptPublicationState> {
  const publicId = r.public ? (r.publicId ?? newPublicReceiptId()) : null;
  let res: unknown;
  try {
    res = await tx.execute(
      sql`select is_public, public_id,
                 to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
            from set_receipt_publication(${r.actionId}::uuid, ${r.userId}::uuid, ${r.public}, ${publicId})`,
    );
  } catch (e) {
    for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
      const code = RECEIPT_PUBLICATION_ERROR_CODES.find((c) => x.message.startsWith(`${c}:`));
      if (code !== undefined)
        throw new ReceiptPublicationError(code, x.message.slice(code.length + 1).trim(), {
          cause: e,
        });
    }
    throw e;
  }
  const row = (res as { rows: Row[] }).rows[0];
  if (row === undefined) throw new Error("set_receipt_publication: the database returned no row");
  return { public: row.is_public, publicId: row.public_id, occurredAt: new Date(row.at) };
}

/**
 * The action a public id shows, or null: unknown, malformed, withdrawn, replaced, no longer
 * eligible, a sandbox action's and an erased org's are all the same null. Call it with no org in
 * the session, then read the receipt inside `withOrg(orgId)` and project it by the allowlist.
 */
export async function findPublicReceiptAction(
  db: Db,
  publicId: string,
): Promise<{ readonly orgId: string; readonly actionId: string } | null> {
  // Only the length is checked here (ADR-005 §2.11: no branch on the format beyond it). A NUL
  // cannot be sent to PostgreSQL as text at all, so it is the same "nothing" without a query.
  if (publicId.length !== 22 || publicId.includes("\0")) return null;
  const res: unknown = await db.execute(
    sql`select org_id, action_id from public_receipt_action(${publicId})`,
  );
  const row = (res as { rows: { org_id: string; action_id: string }[] }).rows[0];
  return row === undefined ? null : { orgId: row.org_id, actionId: row.action_id };
}
