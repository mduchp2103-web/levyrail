// REAL POSTGRES: migration 0104 (issue #130 item 1, ADR-006 §2.2): the WordPress credential of a
// managed site is a sealed row bound to its org and site. Tenants A and B have two sites each.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  cmsSiteSealBinding,
  cmsSiteSecretFor,
  cmsSites,
  openCmsSiteSecret,
  sealCmsSiteSecret,
  sealConnectorSecret,
  setCmsSiteSecret,
  withOrg,
} from "../src/index.js";
import { type Tenant, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const KS = ["A", "B"] as const;
const key = { id: "k1", key: randomBytes(32) };

describePg("the sealed credential of a managed site (0104, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let admin: Db;
  const ten = {} as Record<K, Tenant & { second: string }>;
  const url = { A: "https://a.example", B: "https://b.example" } as const;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ({ app, admin } = pgx);
    for (const k of KS) {
      const org = await createOrg(admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 1, org));
      const [s] = await admin
        .insert(cmsSites)
        .values({
          orgId: org,
          kind: "wordpress",
          baseUrl: `https://second-${k.toLowerCase()}.example`,
          credentialRef: "WP_DEMO",
        })
        .returning();
      ten[k] = { ...t, second: s?.id ?? "" };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const binding = (k: K, siteId: string, baseUrl: string) =>
    cmsSiteSealBinding({ orgId: ten[k].org, siteId, baseUrl });
  const store = (k: K, siteId: string, baseUrl: string, credential: string) =>
    setCmsSiteSecret(
      admin,
      siteId,
      sealCmsSiteSecret(key, binding(k, siteId, baseUrl), credential),
    );
  const read = (k: K, siteId: string) =>
    withOrg(app, ten[k].org, (tx) => cmsSiteSecretFor(tx, siteId));
  const count = async (k: K) =>
    (
      await queryRows<{ n: number }>(
        admin,
        sql`select count(*)::int as n from cms_site_secrets where org_id = ${ten[k].org}::uuid`,
      )
    )[0]?.n;

  it("a site's org reads its sealed credential and opens it; another org, another site and no org read nothing", async () => {
    await store("A", ten.A.site, url.A, "a-editor:a-password");
    await store("B", ten.B.site, url.B, "b-editor:b-password");

    const a = await read("A", ten.A.site);
    expect(a).toMatchObject({ siteId: ten.A.site, orgId: ten.A.org, baseUrl: url.A });
    if (a === null) throw new Error("no row");
    expect(openCmsSiteSecret(key, cmsSiteSealBinding(a), a.sealed)).toBe("a-editor:a-password");
    const b = await read("B", ten.B.site);
    if (b === null) throw new Error("no row");
    expect(openCmsSiteSecret(key, cmsSiteSealBinding(b), b.sealed)).toBe("b-editor:b-password");

    // Each org's other site has no credential; the other org's site is not theirs to read.
    expect(await read("A", ten.A.second)).toBeNull();
    expect(await read("A", ten.B.site)).toBeNull();
    expect(await read("B", ten.A.site)).toBeNull();
    expect(await read("A", randomUUID())).toBeNull();
    // Without an org there is no answer at all.
    expect(await cmsSiteSecretFor(app, ten.A.site)).toBeNull();
  });

  it("a row opens only where it was sealed: copied to another site or org, or sealed as a connector secret, it does not", async () => {
    const a = await read("A", ten.A.site);
    if (a === null) throw new Error("no row");
    // A's ciphertext written (by the owner) on A's second site and on B's second site.
    for (const [k, site] of [
      ["A", ten.A.second],
      ["B", ten.B.second],
    ] as const) {
      await setCmsSiteSecret(admin, site, a.sealed);
      const copy = await read(k, site);
      if (copy === null) throw new Error("no row");
      expect(openCmsSiteSecret(key, cmsSiteSealBinding(copy), copy.sealed)).toBeNull();
    }
    // A connector secret sealed with the same key for the same org, id and host.
    const connector = sealConnectorSecret(
      key,
      { orgId: ten.A.org, accountId: ten.A.second, provider: "shopify", host: "second-a.example" },
      "shpat-not-real",
    );
    await setCmsSiteSecret(admin, ten.A.second, connector);
    const asSite = await read("A", ten.A.second);
    if (asSite === null) throw new Error("no row");
    expect(openCmsSiteSecret(key, cmsSiteSealBinding(asSite), asSite.sealed)).toBeNull();

    // A's own second site, sealed properly, opens. (A site row never changes: cms_sites is
    // append-only, so the host a credential was sealed for cannot move under it.)
    await store("A", ten.A.second, "https://second-a.example", "a2:pw");
    const own = await read("A", ten.A.second);
    if (own === null) throw new Error("no row");
    expect(openCmsSiteSecret(key, cmsSiteSealBinding(own), own.sealed)).toBe("a2:pw");
    await expectDbError(
      admin.execute(
        sql`update cms_sites set base_url = 'https://elsewhere.example' where id = ${ten.A.second}::uuid`,
      ),
      /append-only/,
    );
    // One row per site: every write above replaced the site's row.
    expect([await count("A"), await count("B")]).toEqual([2, 2]);
  });

  it("no runtime role reads or writes the table or runs the operator's write; the org of a row is its site's", async () => {
    const sealed = sealCmsSiteSecret(key, binding("A", ten.A.site, url.A), "x:y");
    for (const k of KS) {
      for (const q of [
        sql`select 1 from cms_site_secrets`,
        sql`delete from cms_site_secrets`,
        sql`update cms_site_secrets set key_id = 'k9'`,
        sql`insert into cms_site_secrets (site_id, org_id, key_id, nonce, ciphertext)
            values (${ten[k].second}::uuid, ${ten[k].org}::uuid, 'k1', ${Buffer.alloc(12)}::bytea, ${Buffer.alloc(20)}::bytea)`,
      ])
        await expectDbError(
          withOrg(app, ten[k].org, (tx) => tx.execute(q)),
          /permission denied for table cms_site_secrets/,
        );
      await expectDbError(
        withOrg(app, ten[k].org, (tx) =>
          tx.execute(
            sql`select set_cms_site_secret(${ten[k].site}::uuid, 'k1', ${Buffer.alloc(12)}::bytea, ${Buffer.alloc(20)}::bytea)`,
          ),
        ),
        /permission denied for function set_cms_site_secret/,
      );
    }
    await expectDbError(setCmsSiteSecret(admin, randomUUID(), sealed), /no such site/);
    // The owner itself cannot file A's site under B.
    await expectDbError(
      admin.execute(
        sql`update cms_site_secrets set org_id = ${ten.B.org}::uuid where site_id = ${ten.A.site}::uuid`,
      ),
      /cross-tenant reference/,
    );
    await expectDbError(
      admin.execute(
        sql`update cms_site_secrets set nonce = ${Buffer.alloc(11)}::bytea where site_id = ${ten.A.site}::uuid`,
      ),
      /cms_site_secrets_sizes/,
    );
  });

  it("the erasure of an account deletes that org's sealed credentials, says how many, and leaves the other org's", async () => {
    const person = randomUUID();
    await admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, 'cms-a@example.com')`,
    );
    await admin.execute(
      sql`insert into users (id, org_id, display_name, person_id)
          values (gen_random_uuid(), ${ten.A.org}::uuid, 'Owner', ${person}::uuid)`,
    );
    await admin.execute(
      sql`select * from set_account_lock(${ten.A.org}::uuid, 'on', 'ops', 'erasure')`,
    );
    const erase = async (dryRun: boolean) =>
      Object.fromEntries(
        (
          await queryRows<{ class: string; rows: string }>(
            admin,
            sql`select class, rows from erase_account(${person}::uuid, 'operator one', 'customer request', ${dryRun})`,
          )
        ).map((r) => [r.class, Number(r.rows)]),
      );
    expect((await erase(true)).cms_site_secrets_deleted).toBe(2);
    // A dry run deletes nothing.
    expect(await count("A")).toBe(2);
    expect((await erase(false)).cms_site_secrets_deleted).toBe(2);
    expect([await count("A"), await count("B")]).toEqual([0, 2]);
    expect(await read("A", ten.A.site)).toBeNull();
    expect(await read("B", ten.B.site)).not.toBeNull();
  });
});
