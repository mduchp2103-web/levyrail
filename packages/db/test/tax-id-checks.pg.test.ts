// REAL POSTGRES group: tenant isolation of tax_id_checks (role levyrail_app + RLS).
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, parties, partyTaxIds, taxIdChecks, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";
import { first } from "./pglite.js";

describePg("tax_id_checks isolation (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const org = { A: "", B: "", P: "", S: "" };
  const taxIdRow = { A: "", B: "", S: "" };

  const seed = async (orgId: string, tag: string): Promise<string> => {
    const party = first(
      await pgx.admin
        .insert(parties)
        .values({ orgId, kind: "business", countryCode: "DE" })
        .returning(),
    );
    const row = first(
      await pgx.admin
        .insert(partyTaxIds)
        .values({ partyId: party.id, jurisdictionCode: "DE", taxId: `DE${tag}` })
        .returning(),
    );
    await pgx.admin.insert(taxIdChecks).values({
      partyTaxIdId: row.id,
      checkedAt: new Date("2026-11-17T10:00:00Z"),
      service: "vies",
      result: "valid",
      requesterTaxId: "PL1",
      rawResponse: { tag },
    });
    return row.id;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    org.A = await createOrg(pgx.admin, "A");
    org.B = await createOrg(pgx.admin, "B");
    org.P = await createOrg(pgx.admin, "P", "platform");
    org.S = await createOrg(pgx.admin, "S", "seller", org.P);
    taxIdRow.A = await seed(org.A, "111");
    taxIdRow.B = await seed(org.B, "222");
    taxIdRow.S = await seed(org.S, "333");
  });

  afterAll(async () => {
    await pgx.close();
  });

  const visible = (orgId: string) =>
    withOrg(app, orgId, (tx) => tx.select({ raw: taxIdChecks.rawResponse }).from(taxIdChecks));

  it("customer A sees its own checks and nothing of customer B", async () => {
    expect((await visible(org.A)).map((r) => r.raw)).toEqual([{ tag: "111" }]);
    expect((await visible(org.B)).map((r) => r.raw)).toEqual([{ tag: "222" }]);
  });

  it("a platform sees its seller's checks, a stranger does not", async () => {
    expect((await visible(org.P)).map((r) => r.raw)).toEqual([{ tag: "333" }]);
    expect((await visible(org.A)).some((r) => JSON.stringify(r.raw).includes("333"))).toBe(false);
  });

  it("without app.org_id nothing is visible", async () => {
    const rows = await app.transaction((tx) => tx.select().from(taxIdChecks));
    expect(rows).toEqual([]);
  });

  it("customer A cannot add a check to customer B's tax id", async () => {
    await expectDbError(
      withOrg(app, org.A, (tx) =>
        tx.insert(taxIdChecks).values({
          partyTaxIdId: taxIdRow.B,
          checkedAt: new Date(),
          service: "vies",
          result: "invalid",
          requesterTaxId: "PL1",
          rawResponse: {},
        }),
      ),
      /row-level security|foreign key/,
    );
  });

  it("the app role can add a check to its own tax id but not change or delete one", async () => {
    await withOrg(app, org.A, (tx) =>
      tx.insert(taxIdChecks).values({
        partyTaxIdId: taxIdRow.A,
        checkedAt: new Date(),
        service: "vies",
        result: "unavailable",
        requesterTaxId: "PL1",
        rawResponse: {},
      }),
    );
    for (const stmt of ["update tax_id_checks set result = 'valid'", "delete from tax_id_checks"]) {
      await expectDbError(
        withOrg(app, org.A, (tx) => tx.execute(sql.raw(stmt))),
        /permission denied/,
      );
    }
  });

  it("append-only triggers also stop the owner", async () => {
    for (const stmt of ["update tax_id_checks set result = 'valid'", "delete from tax_id_checks"]) {
      await expectDbError(pgx.admin.execute(sql.raw(stmt)), /append-only/);
    }
  });
});
