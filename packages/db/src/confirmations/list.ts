import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import type { ConfirmationParty } from "../schema.js";
import type { ConfirmationReceiptKind } from "./index.js";

/** One signature of a confirmation, one per key (ADR-034 §3.2, "How a receipt lists"). */
export interface ConfirmationSignatureRow {
  readonly kid: string;
  /** The compact JWS, `levyrail-confirmation+jws`. */
  readonly jws: string;
  readonly signedAt: Date;
}

/** A confirmation or a withdrawal. Never who made it, and never the address. */
export interface ListedConfirmationRow {
  readonly id: string;
  readonly receiptVersion: number;
  readonly as: ConfirmationParty;
  readonly withdraws: string | null;
  readonly confirmedAt: Date;
  readonly addressChangedSinceConfirmation: boolean;
  /** `active` or `withdrawn` for a confirmation; null for a withdrawal. */
  readonly state: "active" | "withdrawn" | null;
  /** Oldest first; empty while it waits for the signer. */
  readonly signatures: readonly ConfirmationSignatureRow[];
}

/** The contract's bound on a list (`ConfirmationList`). */
export const MAX_LISTED_CONFIRMATIONS = 1000;

const FN = "list_confirmations";
const rowsOf = (r: unknown): Record<string, unknown>[] =>
  (r as { rows: Record<string, unknown>[] }).rows;
const str = (v: unknown): string => {
  if (typeof v !== "string") throw new Error(`${FN}: unexpected column type`);
  return v;
};
const date = (v: unknown): Date => {
  const d = v instanceof Date ? v : new Date(str(v));
  if (Number.isNaN(d.getTime())) throw new Error(`${FN}: unexpected column type`);
  return d;
};
const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");

/**
 * Every confirmation and withdrawal of one receipt of the session's org, oldest first, each with its
 * signatures. An unknown or foreign receipt gives an empty list too: the caller first applies the
 * receipt's own visibility (spec §1.4) and answers its 404.
 */
export async function listConfirmations(
  tx: Db,
  q: { readonly kind: ConfirmationReceiptKind; readonly receiptId: string },
): Promise<ListedConfirmationRow[]> {
  const receipt = q.kind === "action" ? sql`c.action_id` : sql`c.verification_id`;
  const rows = rowsOf(
    await tx.execute(sql`
      select c.id, c.receipt_version, c.party, c.withdraws, c.confirmed_at,
             c.address_changed_since_confirmation as changed,
             exists (select 1 from receipt_confirmations w where w.withdraws = c.id) as withdrawn
        from receipt_confirmations c
       where ${receipt} = ${q.receiptId}::uuid and c.org_id = app_current_org_id()
       order by c.confirmed_at, c.id limit ${MAX_LISTED_CONFIRMATIONS + 1}`),
  );
  // never a cut list: a missing withdrawal would show a confirmation as active
  if (rows.length > MAX_LISTED_CONFIRMATIONS)
    throw new Error(`${FN}: too many rows for one receipt`);
  if (rows.length === 0) return [];
  const signed = rowsOf(
    await tx.execute(sql`
      select s.confirmation_id, s.kid, s.payload, s.signature, s.signed_at
        from confirmation_signatures s join receipt_confirmations c on c.id = s.confirmation_id
       where ${receipt} = ${q.receiptId}::uuid and c.org_id = app_current_org_id()
         and s.org_id = c.org_id
       order by s.signed_at, s.kid`),
  );
  const signatures = new Map<string, ConfirmationSignatureRow[]>();
  for (const s of signed) {
    if (!(s["payload"] instanceof Uint8Array) || !(s["signature"] instanceof Uint8Array))
      throw new Error(`${FN}: unexpected column type`);
    const kid = str(s["kid"]);
    // RFC 8785 sorts the members, so this literal is the canonical header; a kid is
    // lr-<yyyymm>-<8 hex> (0114), with no character JSON would escape
    const header = `{"alg":"EdDSA","kid":"${kid}","typ":"levyrail-confirmation+jws"}`;
    const id = str(s["confirmation_id"]);
    const jws = `${b64u(Buffer.from(header, "utf8"))}.${b64u(s["payload"])}.${b64u(s["signature"])}`;
    signatures.set(id, [
      ...(signatures.get(id) ?? []),
      { kid, jws, signedAt: date(s["signed_at"]) },
    ]);
  }
  return rows.map((r) => {
    const as = str(r["party"]);
    if (as !== "agency" && as !== "client") throw new Error(`${FN}: unexpected party`);
    const id = str(r["id"]);
    const withdraws = r["withdraws"] === null ? null : str(r["withdraws"]);
    return {
      id,
      receiptVersion: Number(r["receipt_version"]),
      as,
      withdraws,
      confirmedAt: date(r["confirmed_at"]),
      addressChangedSinceConfirmation: r["changed"] === true,
      state: withdraws !== null ? null : r["withdrawn"] === true ? "withdrawn" : "active",
      signatures: signatures.get(id) ?? [],
    };
  });
}
