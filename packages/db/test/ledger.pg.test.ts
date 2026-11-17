// REAL POSTGRES group: concurrent ledger writers on separate connections.
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { appendLedgerEntry, ledgerEntries, verifyLedgerChain, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

describePg("ledger concurrency (real Postgres)", () => {
  let pgx: FreshPostgres;
  let orgId: string;

  beforeAll(async () => {
    pgx = await freshPostgres();
    orgId = await createOrg(pgx.admin, "Concurrent");
  });

  afterAll(async () => {
    await pgx.close();
  });

  it("20 parallel appends give seq 1..20 and a valid chain", async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        withOrg(pgx.app, orgId, (tx) =>
          appendLedgerEntry(tx, {
            orgId,
            entryKind: "sale",
            account: "revenue",
            amount: { num: BigInt(i + 1), den: 100n },
            currency: "EUR",
          }),
        ),
      ),
    );
    const rows = await pgx.admin
      .select({ seq: ledgerEntries.seq })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.orgId, orgId))
      .orderBy(asc(ledgerEntries.seq));
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 20 }, (_, i) => BigInt(i + 1)));
    expect(await verifyLedgerChain(pgx.admin, orgId)).toEqual({ ok: true, count: 20 });
    expect(await withOrg(pgx.app, orgId, (tx) => verifyLedgerChain(tx, orgId))).toEqual({
      ok: true,
      count: 20,
    });
  });
});
