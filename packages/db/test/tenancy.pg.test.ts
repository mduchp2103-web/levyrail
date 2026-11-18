// REAL POSTGRES group: role levyrail_app + row-level security.
import { count, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import * as t from "../src/index.js";
import { type Db, organizations, transactions, withOrg } from "../src/index.js";
import { APPEND_ONLY_TABLES, createOrg, seedOrgGraph } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const TENANT_TABLES = {
  organizations: t.organizations,
  tax_registrations: t.taxRegistrations,
  parties: t.parties,
  party_tax_ids: t.partyTaxIds,
  identifiers: t.identifiers,
  agents: t.agents,
  raw_events: t.rawEvents,
  transactions: t.transactions,
  observations: t.observations,
  evidence: t.evidence,
  tax_determinations: t.taxDeterminations,
  ledger_entries: t.ledgerEntries,
};

describePg("tenant isolation (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  // platformP owns sellerS; platformQ owns sellerT; orgA and orgB stand alone.
  const ids: Record<"A" | "B" | "P" | "S" | "Q" | "T", string> = {
    A: "",
    B: "",
    P: "",
    S: "",
    Q: "",
    T: "",
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    const { admin } = pgx;
    ids.A = await createOrg(admin, "A");
    ids.B = await createOrg(admin, "B");
    ids.P = await createOrg(admin, "P", "platform");
    ids.S = await createOrg(admin, "S", "seller", ids.P);
    ids.Q = await createOrg(admin, "Q", "platform");
    ids.T = await createOrg(admin, "T", "seller", ids.Q);
    for (const [tag, id] of Object.entries(ids)) await seedOrgGraph(admin, id, tag);
  });

  afterAll(async () => {
    await pgx.close();
  });

  /** Row counts per tenant table as seen by `orgId` (null = app.org_id not set). */
  async function visibleCounts(orgId: string | null): Promise<Record<string, number>> {
    const countAll = async (db: Db) => {
      const out: Record<string, number> = {};
      for (const [name, table] of Object.entries(TENANT_TABLES)) {
        const [row] = await db.select({ n: count() }).from(table);
        out[name] = row?.n ?? -1;
      }
      return out;
    };
    return orgId === null ? app.transaction(countAll) : withOrg(app, orgId, countAll);
  }

  const all = (n: number) => Object.fromEntries(Object.keys(TENANT_TABLES).map((k) => [k, n]));

  it("runs as a role without BYPASSRLS that owns no table", async () => {
    const r = await queryRows<{ user: string; bypass: boolean; owned: number }>(
      app,
      sql`
      select current_user as user,
             (select rolbypassrls from pg_roles where rolname = current_user) as bypass,
             (select count(*)::int from pg_tables where tableowner = current_user) as owned`,
    );
    expect(r[0]).toEqual({ user: "levyrail_app", bypass: false, owned: 0 });
  });

  it("an org sees only its own rows in every table", async () => {
    expect(await visibleCounts(ids.A)).toEqual(all(1));
    const rows = await withOrg(app, ids.A, (tx) => tx.select().from(transactions));
    expect(rows.map((r) => r.orgId)).toEqual([ids.A]);
  });

  it("a platform sees its sellers but not another platform's", async () => {
    expect(await visibleCounts(ids.P)).toEqual(all(2));
    const orgs = await withOrg(app, ids.P, (tx) => tx.select().from(organizations));
    expect(orgs.map((o) => o.id).sort()).toEqual([ids.P, ids.S].sort());
  });

  it("a seller does not see its platform", async () => {
    const orgs = await withOrg(app, ids.S, (tx) => tx.select().from(organizations));
    expect(orgs.map((o) => o.id)).toEqual([ids.S]);
  });

  it("without app.org_id nothing is visible", async () => {
    expect(await visibleCounts(null)).toEqual(all(0));
  });

  it("cannot write rows for another org", async () => {
    await expectDbError(
      withOrg(app, ids.A, (tx) =>
        tx.insert(transactions).values({
          orgId: ids.B,
          rail: "card",
          externalRef: "x",
          occurredAt: new Date(),
          amountMinor: 1n,
          assetId: "swift:0/iso4217:EUR",
          assetRegistryVersion: "2026-11-18.1",
          assetDecimals: 2,
          kind: "sale",
        }),
      ),
      /row-level security/,
    );
  });

  it("the app role can only INSERT and SELECT on append-only tables", async () => {
    for (const name of APPEND_ONLY_TABLES) {
      for (const stmt of [`update ${name} set id = id`, `delete from ${name}`]) {
        await expectDbError(
          withOrg(app, ids.A, (tx) => tx.execute(sql.raw(stmt))),
          /permission denied/,
        );
      }
    }
  });

  it("append-only triggers also stop the owner", async () => {
    for (const name of APPEND_ONLY_TABLES) {
      for (const stmt of [`update ${name} set id = id`, `delete from ${name}`]) {
        await expectDbError(pgx.admin.execute(sql.raw(stmt)), /append-only/);
      }
    }
  });
});
