// REAL POSTGRES: withOrgSnapshot gives one consistent, read-only view (Codex, #98). Two tenants.
import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, users, withOrg, withOrgSnapshot } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

describePg("withOrgSnapshot (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let A: string;
  let B: string;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    A = await createOrg(pgx.admin, "A");
    B = await createOrg(pgx.admin, "B");
    for (const o of [A, B])
      await withOrg(app, o, (tx) => tx.insert(users).values({ orgId: o, displayName: "u" }));
  });
  afterAll(async () => {
    await pgx.close();
  });

  const usersOf = async (tx: Db, org: string) =>
    (await tx.select({ n: count() }).from(users).where(eq(users.orgId, org)))[0]?.n;

  it("a row committed by another connection mid-read stays invisible; writes are refused", async () => {
    const seen = await withOrgSnapshot(app, A, async (tx) => {
      const before = await usersOf(tx, A);
      await withOrg(app, A, (other) =>
        other.insert(users).values({ orgId: A, displayName: "late" }),
      );
      const after = await usersOf(tx, A);
      const otherTenant = await usersOf(tx, B);
      return { before, after, otherTenant };
    });
    expect(seen).toEqual({ before: 1, after: 1, otherTenant: 0 });
    expect(await withOrg(app, A, (tx) => usersOf(tx, A))).toBe(2);
    await expect(
      withOrgSnapshot(app, A, (tx) => tx.insert(users).values({ orgId: A, displayName: "x" })),
    ).rejects.toThrow();
  });
});
