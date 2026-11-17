import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Db,
  GENESIS_HASH,
  appendLedgerEntry,
  canonicalLedgerString,
  ledgerHash,
  verifyLedgerChain,
  withOrg,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { freshPglite } from "./pglite.js";

let client: PGlite;
let db: Db;
let orgA: string;
let orgB: string;

const entry = (orgId: string, i: number) => ({
  orgId,
  entryKind: "sale",
  account: "revenue",
  amount: { num: BigInt(i) * 10n ** 21n, den: 3n },
  currency: "ETH",
});

/** Edit a ledger row behind the trigger's back, as a superuser could. */
async function tamper(statement: string): Promise<void> {
  await client.exec(`
    alter table ledger_entries disable trigger ledger_entries_append_only;
    ${statement};
    alter table ledger_entries enable trigger ledger_entries_append_only;`);
}

beforeAll(async () => {
  ({ client, db } = await freshPglite());
  orgA = await createOrg(db, "A");
  orgB = await createOrg(db, "B");
  for (let i = 1; i <= 5; i++) await appendLedgerEntry(db, entry(orgA, i));
  await appendLedgerEntry(db, entry(orgB, 1));
});

describe("ledger hash chain", () => {
  it("starts each org at seq 1 with the genesis prev_hash", async () => {
    const b = await verifyLedgerChain(db, orgB);
    expect(b).toEqual({ ok: true, count: 1 });
    const r = await client.query<{ prev_hash: string; seq: string }>(
      "select prev_hash, seq::text from ledger_entries where org_id = $1",
      [orgB],
    );
    expect(r.rows[0]).toEqual({ prev_hash: GENESIS_HASH, seq: "1" });
  });

  it("links rows and stores reduced rationals", async () => {
    const e = await appendLedgerEntry(db, { ...entry(orgB, 2), amount: { num: 4n, den: -8n } });
    expect([e.seq, e.amountNum, e.amountDen]).toEqual([2n, -1n, 2n]);
    expect(e.hash).toBe(ledgerHash(e.prevHash, e));
    expect(canonicalLedgerString(e)).toContain('"amount_num":"-1"');
  });

  it("verifies a valid chain", async () => {
    expect(await verifyLedgerChain(db, orgA)).toEqual({ ok: true, count: 5 });
    expect(await verifyLedgerChain(db, "00000000-0000-7000-8000-000000000000")).toEqual({
      ok: true,
      count: 0,
    });
  });

  it("works inside withOrg", async () => {
    const e = await withOrg(db, orgB, (tx) => appendLedgerEntry(tx, entry(orgB, 3)));
    expect(e.seq).toBe(3n);
    await expect(withOrg(db, "not-a-uuid", () => Promise.resolve(1))).rejects.toThrow(RangeError);
  });

  it("points at the first tampered row (hash mismatch)", async () => {
    const orig = await client.query<{ n: string }>(
      `select amount_num::text as n from ledger_entries where org_id = $1 and seq = 3`,
      [orgA],
    );
    await tamper(`update ledger_entries set amount_num = 999 where org_id = '${orgA}' and seq = 3`);
    const v = await verifyLedgerChain(db, orgA);
    expect(v).toMatchObject({ ok: false, seq: 3n, reason: "hash_mismatch" });
    // Restoring the original value heals the chain.
    const n = orig.rows[0]?.n ?? "";
    await tamper(
      `update ledger_entries set amount_num = ${n} where org_id = '${orgA}' and seq = 3`,
    );
    expect(await verifyLedgerChain(db, orgA)).toEqual({ ok: true, count: 5 });
  });

  it("detects a rewritten link and a deleted row", async () => {
    await tamper(
      `update ledger_entries set prev_hash = repeat('1', 64) where org_id = '${orgA}' and seq = 4`,
    );
    expect(await verifyLedgerChain(db, orgA)).toMatchObject({
      seq: 4n,
      reason: "prev_hash_mismatch",
    });
    await tamper(`delete from ledger_entries where org_id = '${orgA}' and seq = 2`);
    expect(await verifyLedgerChain(db, orgA)).toMatchObject({ seq: 3n, reason: "seq_gap" });
  });
});
