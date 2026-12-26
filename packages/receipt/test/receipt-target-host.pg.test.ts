// R10-F2, ADR-018a §2.5: the private receipt of a `cms_post` names its site by `target.host` also
// before anything is signed. The value is the payload builder's (`receipt_target_host`, 0191), so a
// later signature carries the same one; a host that is not public, another org's action and an
// erased org give none. Two orgs, two sites each.
import { cmsDrafts, cmsSites, type Db, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Tenant, action, tenant, workflow } from "../../db/test/action-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "../../db/test/pg.js";
import { buildReceipt } from "../src/index.js";

describePg("target.host of an unsigned cms_post receipt (0191, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  /** Each org with its fixture site (a `.example` host, not public) and a second, public one. */
  const ten = {} as Record<"A" | "B", { local: Tenant; shop: Tenant; host: string }>;

  /** A second site of the org, at `baseUrl`, with four free drafts. */
  const site = async (t: Tenant, baseUrl: string): Promise<Tenant> => {
    const [s] = await pgx.admin
      .insert(cmsSites)
      .values({ orgId: t.org, kind: "wordpress", baseUrl, credentialRef: "WP_DEMO" })
      .returning();
    if (s === undefined) throw new Error("no site");
    const drafts = await pgx.admin
      .insert(cmsDrafts)
      .values([100, 101, 102, 103].map((p) => ({ orgId: t.org, siteId: s.id, postId: String(p) })))
      .returning();
    return { ...t, site: s.id, drafts: drafts.map((d) => d.id) };
  };
  const propose = (t: Tenant, k: string) =>
    withOrg(app, t.org, async (tx) => action(tx, t, await workflow(tx, t, `w${k}`), k, k));
  const receipt = (t: Tenant, id: string) =>
    withOrg(app, t.org, (tx) => buildReceipt(tx, t.org, id, "EUR"));
  const hostAs = async (org: string, id: string) =>
    (
      await queryRows<{ host: string | null }>(
        app,
        sql`select set_config('app.org_id', ${org}, false), receipt_target_host(${id}::uuid) as host`,
      )
    )[0]?.host;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const [k, host] of [
      ["A", "shop-a.levyrail-test.com"],
      ["B", "shop-b.levyrail-test.com"],
    ] as const) {
      const local = await tenant(pgx.admin, k, 2);
      // Upper case and a port: the builder's rule lower-cases the host and drops the port.
      ten[k] = { local, shop: await site(local, `https://${host.toUpperCase()}:8443/wp`), host };
    }
  });
  afterAll(async () => pgx.close());

  it("names the public host of the action's own site, in each org", async () => {
    for (const k of ["A", "B"] as const) {
      const t = ten[k];
      const a = await propose(t.shop, `pub${k}`);
      const r = await receipt(t.shop, a.id);
      expect(r.target).toEqual({
        kind: "cms_post",
        site_id: t.shop.site,
        post_id: a.postId,
        draft_version: a.draftVersion,
        host: t.host,
      });
      expect(r.signatures).toBeUndefined();
      // The same value the payload builder signs once the action is closed (setup only: closed
      // directly, with the triggers off).
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`update actions set execution_status = 'FAILED', closed_at = now()
                              where id = ${a.id}::uuid`);
      });
      const [core] = await queryRows<{ host: string | null }>(
        pgx.admin,
        sql`select receipt_payload_core(${a.id}::uuid)->'target'->>'host' as host`,
      );
      expect(core?.host).toBe(t.host);
      expect(await hostAs(t.local.org, a.id)).toBe(t.host);
    }
  });

  it("names none for a host that is not public", async () => {
    const t = ten.A.local;
    const a = await propose(t, "localA");
    const r = await receipt(t, a.id);
    expect(r.target).toEqual({
      kind: "cms_post",
      site_id: t.site,
      post_id: a.postId,
      draft_version: a.draftVersion,
    });
  });

  it("gives another org nothing, and the API role cannot read around it", async () => {
    const a = await propose(ten.A.shop, "crossA");
    expect(await hostAs(ten.A.local.org, a.id)).toBe(ten.A.host);
    expect(await hostAs(ten.B.local.org, a.id)).toBeNull();
    expect(await hostAs("00000000-0000-4000-8000-000000000000", a.id)).toBeNull();
    // An action id that does not exist.
    expect(await hostAs(ten.A.local.org, crypto.randomUUID())).toBeNull();
  });

  it("gives none once the org is erased, and the other org keeps its host", async () => {
    const a = await propose(ten.A.shop, "eraseA");
    const b = await propose(ten.B.shop, "eraseB");
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
                           values (${ten.A.local.org}::uuid, now(), gen_random_uuid())`);
    });
    expect(await hostAs(ten.A.local.org, a.id)).toBeNull();
    expect((await receipt(ten.A.shop, a.id)).target).not.toHaveProperty("host");
    expect((await receipt(ten.B.shop, b.id)).target).toMatchObject({ host: ten.B.host });
  });
});
