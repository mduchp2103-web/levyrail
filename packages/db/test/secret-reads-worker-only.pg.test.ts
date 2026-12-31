// REAL POSTGRES (ADR-015 §2.7): only the worker's role reads a stored secret, and only of the org of its
// session. Two orgs with a connector each.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  cmsSiteSecretFor,
  connectorSecretFor,
  slackInstallationSecretFor,
  withOrg,
} from "../src/index.js";
import { tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("the stored secrets are the worker's (real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs: string[] = [];
  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const name of ["Sa", "Sb"]) {
      const org = await createOrg(pgx.admin, name);
      const t = await withOrg(pgx.app, org, (tx) => tenant(tx, name, 1, org));
      await withOrg(pgx.app, org, (tx) =>
        tx.execute(sql`select connect_connector_account(gen_random_uuid(), ${t.user}::uuid, 'shopify', ${name},
          ${`${name.toLowerCase()}-shop.myshopify.com`}, ${`key-${name.toLowerCase()}`}, decode(repeat('01', 12), 'hex'), decode(repeat('0a', 20), 'hex'))`),
      );
      orgs.push(org);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the API's role is refused each of them", async () => {
    for (const org of orgs) {
      const as = (f: Parameters<typeof withOrg<unknown>>[2]) => withOrg(pgx.app, org, f);
      const site = crypto.randomUUID();
      await expectDbError(
        as((tx) => connectorSecretFor(tx, "shopify")),
        /permission denied/,
      );
      await expectDbError(
        as((tx) => connectorSecretFor(tx, "shopify", "x.test")),
        /permission denied/,
      );
      await expectDbError(
        as((tx) => cmsSiteSecretFor(tx, site)),
        /permission denied/,
      );
      await expectDbError(
        as((tx) => slackInstallationSecretFor(tx)),
        /permission denied/,
      );
    }
  });

  it("the worker's role reads its session's org, and no other", async () => {
    const key = async (org: string) =>
      (
        await withOrg(pgx.worker, org, (tx) =>
          queryRows<{ key_id: string }>(
            tx,
            sql`select key_id from connector_secret_for('shopify')`,
          ),
        )
      ).map((r) => r.key_id);
    expect([await key(orgs[0] ?? ""), await key(orgs[1] ?? "")]).toEqual([["key-sa"], ["key-sb"]]);
    expect(
      await withOrg(pgx.worker, orgs[0] ?? "", (tx) => slackInstallationSecretFor(tx)),
    ).toBeNull();
    expect(
      await withOrg(pgx.worker, orgs[0] ?? "", (tx) => cmsSiteSecretFor(tx, crypto.randomUUID())),
    ).toBeNull();
  });
});
