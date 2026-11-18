import { createHash } from "node:crypto";
import { asc, desc, eq, sql } from "drizzle-orm";
import { type Rational, rational } from "@levyrail/money";
import type { Db } from "./db.js";
import { ledgerEntries } from "./schema.js";
import { uuidv7 } from "@levyrail/contracts";

export type LedgerEntry = typeof ledgerEntries.$inferSelect;

export const GENESIS_HASH = "0".repeat(64);

export interface LedgerEntryInput {
  orgId: string;
  transactionId?: string | null;
  entryKind: string;
  account: string;
  amount: Rational;
  currency: string;
}

type HashedFields = Omit<LedgerEntry, "prevHash" | "hash">;

/** Canonical form of a row: JSON with a fixed field order, big numbers as strings. */
export function canonicalLedgerString(e: HashedFields): string {
  return JSON.stringify({
    id: e.id,
    org_id: e.orgId,
    seq: e.seq.toString(),
    transaction_id: e.transactionId,
    entry_kind: e.entryKind,
    account: e.account,
    amount_num: e.amountNum.toString(),
    amount_den: e.amountDen.toString(),
    currency: e.currency,
    recorded_at: e.recordedAt.toISOString(),
  });
}

/** hash = sha256(prev_hash + canonical string), hex. */
export const ledgerHash = (prevHash: string, e: HashedFields): string =>
  createHash("sha256")
    .update(prevHash + canonicalLedgerString(e))
    .digest("hex");

const lockOrgLedger = (tx: Db, orgId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ledger:${orgId}`}, 0))`);

/**
 * Appends one entry to the org's hash chain. A per-org transaction-level advisory lock
 * serialises concurrent writers, so seq stays gap-free and the chain never forks.
 */
export async function appendLedgerEntry(db: Db, input: LedgerEntryInput): Promise<LedgerEntry> {
  const amount = rational(input.amount.num, input.amount.den);
  return db.transaction(async (tx) => {
    await lockOrgLedger(tx, input.orgId);
    const [last] = await tx
      .select({ seq: ledgerEntries.seq, hash: ledgerEntries.hash })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.orgId, input.orgId))
      .orderBy(desc(ledgerEntries.seq))
      .limit(1);
    const fields: HashedFields = {
      id: uuidv7(),
      orgId: input.orgId,
      seq: (last?.seq ?? 0n) + 1n,
      transactionId: input.transactionId ?? null,
      entryKind: input.entryKind,
      account: input.account,
      amountNum: amount.num,
      amountDen: amount.den,
      currency: input.currency,
      recordedAt: new Date(),
    };
    const prevHash = last?.hash ?? GENESIS_HASH;
    const [row] = await tx
      .insert(ledgerEntries)
      .values({ ...fields, prevHash, hash: ledgerHash(prevHash, fields) })
      .returning();
    if (row === undefined) throw new Error("Ledger insert returned no row");
    return row;
  });
}

export type LedgerVerification =
  | { ok: true; count: number }
  | {
      ok: false;
      seq: bigint;
      id: string;
      reason: "seq_gap" | "prev_hash_mismatch" | "hash_mismatch";
    };

/** Re-checks the whole chain of an org; reports the first broken row. */
export async function verifyLedgerChain(db: Db, orgId: string): Promise<LedgerVerification> {
  const rows = await db
    .select()
    .from(ledgerEntries)
    .where(eq(ledgerEntries.orgId, orgId))
    .orderBy(asc(ledgerEntries.seq));
  let prevHash = GENESIS_HASH;
  let expectedSeq = 1n;
  for (const row of rows) {
    const fail = (reason: "seq_gap" | "prev_hash_mismatch" | "hash_mismatch") =>
      ({ ok: false, seq: row.seq, id: row.id, reason }) as const;
    if (row.seq !== expectedSeq) return fail("seq_gap");
    if (row.prevHash !== prevHash) return fail("prev_hash_mismatch");
    if (row.hash !== ledgerHash(row.prevHash, row)) return fail("hash_mismatch");
    prevHash = row.hash;
    expectedSeq += 1n;
  }
  return { ok: true, count: rows.length };
}
