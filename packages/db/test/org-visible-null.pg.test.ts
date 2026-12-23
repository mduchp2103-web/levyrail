// REAL POSTGRES: app_org_visible is false, never NULL, when the session has no org (0155; escape
// record and pattern 29, #1886). Before it, a SECURITY DEFINER function's `IF NOT
// app_org_visible(x) THEN raise` let a caller with no `app.org_id` through: the app role, outside
// withOrg, could revoke any org's API key. Two tenants: A's key is revoked by nobody without A's org.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("app_org_visible with no session org (0155, real Postgres)", () => {
  let pgx: FreshPostgres;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });
  const revokedAt = async (key: string) =>
    (await queryRows<{ revoked: boolean }>(pgx.admin, sql`select revoked_at is not null as revoked from api_keys where id = ${key}::uuid`))[0]?.revoked; // prettier-ignore

  it("is false, not NULL, with app.org_id unset or empty; true for the session's org; false for another", async () => {
    const [a, b] = [
      await delegatedTenant(pgx, "OvA", 1_000n),
      await delegatedTenant(pgx, "OvB", 1_000n),
    ];
    const visible = (q: typeof pgx.app) =>
      queryRows<{ v: boolean | null }>(q, sql`select app_org_visible(${a.org}::uuid) as v`).then((r) => r[0]?.v); // prettier-ignore
    expect(await visible(pgx.app)).toBe(false);
    await pgx.app.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', '', true)`);
      expect(await visible(tx)).toBe(false);
    });
    expect(await withOrg(pgx.app, a.org, (tx) => visible(tx))).toBe(true);
    expect(await withOrg(pgx.app, b.org, (tx) => visible(tx))).toBe(false);
  });

  it("the app role outside withOrg revokes no org's key; in the key's org it does", async () => {
    const [a, b] = [
      await delegatedTenant(pgx, "OvC", 1_000n),
      await delegatedTenant(pgx, "OvD", 1_000n),
    ];
    const key = a.keys[0];
    await expectDbError(queryRows(pgx.app, sql`select revoke_api_key(${key}::uuid, now(), null::uuid)`), /not found/); // prettier-ignore
    await expectDbError(
      queryRows(pgx.app, sql`select revoke_api_key(${key}::uuid, now())`),
      /not found/,
    );
    await expectDbError(
      withOrg(pgx.app, b.org, (tx) => queryRows(tx, sql`select revoke_api_key(${key}::uuid, now(), null::uuid)`)), // prettier-ignore
      /not found/,
    );
    expect(await revokedAt(key)).toBe(false);
    await withOrg(pgx.app, a.org, (tx) => queryRows(tx, sql`select revoke_api_key(${key}::uuid, now(), null::uuid)`)); // prettier-ignore
    expect(await revokedAt(key)).toBe(true);
  });
});
