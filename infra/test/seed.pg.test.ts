// REAL POSTGRES. The demo seed (deploy spec §5, infra/seed): idempotent, one transaction, INSERT
// only, two tenants and two sites that never reference each other, nothing secret stored, and the
// runtime role sees one tenant at a time through row-level security. The database is migrated by the
// real migration job first. The manifest used here is the real one plus a second site on the second
// tenant, so two tenants and two sites are always in play (rule 16).
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { runMigrations } from "../../apps/migrate/src/main.js";
import { SeedError, main, parseManifest, seed, seedDiagnostic, uuidV5 } from "../seed/seed.js";

const adminUrl = process.env.DATABASE_URL;
const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_seed_${suffix}`;
const runtimeRole = `levyrail_sd_${suffix}`;
const RUNTIME_PASSWORD = `rt-${randomBytes(16).toString("hex")}`;
const urlFor = (database: string, user?: string, password?: string) => {
  const u = new URL(adminUrl ?? "postgres://x@localhost/x");
  u.pathname = `/${database}`;
  if (user !== undefined) u.username = user;
  if (password !== undefined) u.password = password;
  return u.toString();
};
async function on<T>(url: string, f: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await f(c);
  } finally {
    await c.end();
  }
}
const owner = <T>(f: (c: pg.Client) => Promise<T>) => on(urlFor(dbName), f);

// The shipped manifest, plus a second site (another tenant) so that two sites exist.
const shipped = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../seed/demo.json"), "utf8"),
) as { tenants: { key: string; sites: unknown[] }[] };
const second = shipped.tenants.find((t) => t.key === "sample");
if (second === undefined) throw new Error("the shipped manifest lost its second tenant");
second.sites = [
  {
    key: "shop",
    urlEnv: "LEVYRAIL_DEMO_SHOP_URL",
    draftsEnv: "LEVYRAIL_DEMO_SHOP_DRAFTS",
    credentialRef: "WP_SAMPLE_SHOP",
  },
];
const manifest = parseManifest(JSON.stringify(shipped));
const env = {
  LEVYRAIL_DEMO_BLOG_URL: "https://blog.demo.example.test",
  LEVYRAIL_DEMO_BLOG_DRAFTS: "101,102,103",
  LEVYRAIL_DEMO_SHOP_URL: "https://shop.demo.example.test/wp",
  LEVYRAIL_DEMO_SHOP_DRAFTS: "7,8",
};
const counts = () =>
  owner(async (c) => {
    const out: Record<string, number> = {};
    for (const table of [
      "organizations",
      "users",
      "action_agents",
      "budgets",
      "cms_sites",
      "cms_drafts",
    ])
      out[table] = Number(
        (await c.query<{ n: string }>(`select count(*)::text as n from ${table}`)).rows[0]?.n,
      );
    return out;
  });
const run = (m = manifest, e: Record<string, string | undefined> = env) =>
  owner((c) => seed(c, m, e));

describe("manifest and ids (no database)", () => {
  it("UUID v5 matches the RFC 4122 example", () => {
    expect(uuidV5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
      "2ed6657d-e927-568b-95e1-2665a8aea6a2",
    );
    expect(uuidV5("eurovn/client")).toBe(uuidV5("eurovn/client"));
    expect(uuidV5("eurovn/client")).not.toBe(uuidV5("sample/client"));
  });

  it("the shipped manifest is valid, has two tenants, names only environment variables and refs", () => {
    const real = parseManifest(
      readFileSync(resolve(import.meta.dirname, "../seed/demo.json"), "utf8"),
    );
    expect(real.tenants.map((t) => t.client.name)).toEqual(["EuroVN", "Sample workspace (demo)"]);
    expect(JSON.stringify(real)).not.toMatch(/https?:|password|secret|token/i);
  });

  it("refuses a malformed manifest, naming the path and never a value", () => {
    const base = structuredClone(shipped) as unknown as { tenants: Record<string, unknown>[] };
    const bad: [string, (m: typeof base) => void, RegExp][] = [
      [
        "duplicate tenant key",
        (m) => (m.tenants[1] = { ...m.tenants[0], key: "eurovn" }),
        /tenants\[1\]\.key/,
      ],
      [
        "a credential ref in the wrong form",
        (m) =>
          ((m.tenants[0] as { sites: { credentialRef: string }[] }).sites[0] = {
            ...(m.tenants[0] as { sites: Record<string, unknown>[] }).sites[0],
            credentialRef: "wp-lower",
          }),
        /credentialRef/,
      ],
      [
        "a budget as a number",
        (m) => ((m.tenants[0] as { budget: { limitMicros: unknown } }).budget.limitMicros = 5),
        /limitMicros/,
      ],
      [
        "a fractional budget",
        (m) => ((m.tenants[0] as { budget: { limitMicros: string } }).budget.limitMicros = "1.5"),
        /whole micro-units/,
      ],
      [
        "an environment variable outside LEVYRAIL_",
        (m) =>
          ((m.tenants[0] as { sites: unknown[] }).sites[0] = {
            ...(m.tenants[0] as { sites: Record<string, unknown>[] }).sites[0],
            urlEnv: "HOME",
          }),
        /LEVYRAIL_\* variable names/,
      ],
    ];
    for (const [name, mutate, pattern] of bad) {
      const m = structuredClone(base);
      mutate(m);
      expect(() => parseManifest(JSON.stringify(m)), name).toThrow(pattern);
    }
    expect(() => parseManifest("{not json")).toThrow(SeedError);
  });
});

describe.skipIf(adminUrl === undefined)("seed on a migrated database (real PostgreSQL)", () => {
  beforeAll(async () => {
    await on(urlFor("postgres"), async (c) => {
      await c.query(
        `do $$ begin if not exists (select 1 from pg_roles where rolname = 'levyrail_app')
           then create role levyrail_app nologin nosuperuser nobypassrls; end if; end $$`,
      );
      await c.query(`create database ${dbName}`);
    });
    await runMigrations(
      loadMigrateConfig({
        LEVYRAIL_ENV: "production",
        MIGRATION_DATABASE_URL: urlFor(dbName),
        LEVYRAIL_RUNTIME_ROLE: runtimeRole,
        LEVYRAIL_RUNTIME_ROLE_PASSWORD: RUNTIME_PASSWORD,
      }),
    );
  }, 180_000);
  afterAll(async () => {
    await on(urlFor("postgres"), async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      await c.query(`drop role if exists ${runtimeRole}`);
    });
  });

  it("creates both tenants with their users, agents, budgets, sites and drafts", async () => {
    const report = await run();
    expect(report.skippedSites).toEqual([]);
    expect(report.created).toMatchObject({
      organizations: 4,
      users: 2,
      action_agents: 2,
      budgets: 2,
      cms_sites: 2,
      cms_drafts: 5,
    });
    const rows = await owner((c) =>
      c.query<{ name: string; kind: string; parent: string | null }>(
        "select o.name, o.kind, p.name as parent from organizations o left join organizations p on p.id = o.parent_org_id order by o.name",
      ),
    );
    expect(rows.rows).toEqual([
      { name: "EuroVN", kind: "seller", parent: "Levyrail demo account" },
      { name: "Levyrail demo account", kind: "platform", parent: null },
      { name: "Levyrail sample account", kind: "platform", parent: null },
      { name: "Sample workspace (demo)", kind: "seller", parent: "Levyrail sample account" },
    ]);
  }, 60_000);

  it("a second run, and a third, create nothing", async () => {
    const before = await counts();
    for (let i = 0; i < 2; i++) {
      const again = await run();
      expect(Object.values(again.created).every((n) => n === 0)).toBe(true);
    }
    expect(await counts()).toEqual(before);
  });

  it("keeps each tenant's rows apart: no site, draft, agent or user points at another tenant", async () => {
    const stray = await owner((c) =>
      c.query<{ n: string }>(
        `select (select count(*) from cms_drafts d join cms_sites s on s.id = d.site_id where s.org_id <> d.org_id)
              + (select count(*) from cms_sites s join organizations o on o.id = s.org_id where o.kind <> 'seller')
              + (select count(*) from users u join organizations o on o.id = u.org_id where o.kind <> 'seller')
              + (select count(*) from action_agents a join organizations o on o.id = a.org_id where o.kind <> 'seller')
              as n`,
      ),
    );
    expect(stray.rows[0]?.n).toBe("0");
    const perOrg = await owner((c) =>
      c.query<{ org: string; sites: string; drafts: string }>(
        `select o.name as org, (select count(*) from cms_sites s where s.org_id = o.id)::text as sites,
                (select count(*) from cms_drafts d where d.org_id = o.id)::text as drafts
           from organizations o where o.kind = 'seller' order by o.name`,
      ),
    );
    expect(perOrg.rows).toEqual([
      { org: "EuroVN", sites: "1", drafts: "3" },
      { org: "Sample workspace (demo)", sites: "1", drafts: "2" },
    ]);
  });

  it("the runtime role sees one tenant at a time", async () => {
    const [eurovn, sample] = await owner(async (c) => {
      const r = await c.query<{ id: string }>(
        "select id from organizations where name in ('EuroVN', 'Sample workspace (demo)') order by name",
      );
      return r.rows.map((x) => x.id);
    });
    await on(urlFor(dbName, runtimeRole, RUNTIME_PASSWORD), async (c) => {
      const seen = async (org: string) => {
        await c.query("begin");
        await c.query("select set_config('app.org_id', $1, true)", [org]);
        const r = await c.query<{ sites: string; drafts: string; agents: string; users: string }>(
          `select (select count(*) from cms_sites)::text as sites, (select count(*) from cms_drafts)::text as drafts,
                  (select count(*) from action_agents)::text as agents, (select count(*) from users)::text as users`,
        );
        await c.query("commit");
        return r.rows[0];
      };
      expect(await seen(eurovn ?? "")).toEqual({
        sites: "1",
        drafts: "3",
        agents: "1",
        users: "1",
      });
      expect(await seen(sample ?? "")).toEqual({
        sites: "1",
        drafts: "2",
        agents: "1",
        users: "1",
      });
      // Without a tenant, nothing (default deny).
      expect((await c.query("select 1 from cms_sites")).rowCount).toBe(0);
    });
  });

  it("stores no credential: only the name of a server-side secret", async () => {
    const refs = await owner((c) =>
      c.query<{ credential_ref: string }>("select credential_ref from cms_sites order by 1"),
    );
    expect(refs.rows.map((r) => r.credential_ref)).toEqual(["WP_EUROVN_BLOG", "WP_SAMPLE_SHOP"]);
    const dump = await owner((c) =>
      c.query<{ t: string }>("select string_agg(row_to_json(s)::text, ' ') as t from cms_sites s"),
    );
    expect(dump.rows[0]?.t).not.toMatch(/password|LEVYRAIL_CRED|secret/i);
  });

  it("never frees a draft that a workflow already holds", async () => {
    const held = await owner(async (c) => {
      try {
        await c.query(
          "update cms_drafts set assigned_workflow_id = gen_random_uuid(), assigned_at = now() where post_id = '101'",
        );
        return true;
      } catch {
        return false; // a trigger or a foreign key refuses an assignment without a workflow
      }
    });
    if (!held) return;
    await run();
    const rows = await owner((c) =>
      c.query<{ held: boolean }>(
        "select assigned_workflow_id is not null as held from cms_drafts where post_id = '101'",
      ),
    );
    expect(rows.rows[0]?.held).toBe(true);
  });

  it("skips a site with no address configured, and says which", async () => {
    const report = await run(manifest, { LEVYRAIL_DEMO_SHOP_URL: env.LEVYRAIL_DEMO_SHOP_URL });
    expect(report.skippedSites).toEqual(["eurovn/blog"]);
  });

  it("a bad address or draft list stops the whole seed and leaves the database as it was", async () => {
    const before = await counts();
    const fresh = structuredClone(shipped) as unknown as {
      tenants: { key: string; client: { name: string } }[];
    };
    // A tenant that exists only in this run: it must vanish with the failed transaction.
    fresh.tenants[0] = { ...fresh.tenants[0], key: "other", client: { name: "Other tenant" } };
    const m = parseManifest(JSON.stringify(fresh));
    for (const [bad, pattern] of [
      [
        { ...env, LEVYRAIL_DEMO_BLOG_URL: "http://blog.demo.example.test" },
        /must be an https URL without credentials/,
      ],
      [
        { ...env, LEVYRAIL_DEMO_BLOG_URL: "https://u:pw@blog.demo.example.test" },
        /must be an https URL without credentials/,
      ],
      [{ ...env, LEVYRAIL_DEMO_BLOG_DRAFTS: "101,abc" }, /must be distinct positive post ids/],
      [{ ...env, LEVYRAIL_DEMO_BLOG_DRAFTS: "101,101" }, /must be distinct positive post ids/],
      [{ ...env, LEVYRAIL_DEMO_BLOG_DRAFTS: "0" }, /must be distinct positive post ids/],
    ] as const) {
      await expect(run(m, bad)).rejects.toThrow(pattern);
      expect(await counts()).toEqual(before); // "Other tenant" was created inside the same transaction
    }
  });

  it("main(): skipped unless asked, refuses dev settings and a runtime URL, prints no address", async () => {
    const base = { LEVYRAIL_ENV: "production", MIGRATION_DATABASE_URL: urlFor(dbName), ...env };
    expect(await main({ ...base })).toMatch(/^seed skipped/);
    const ran = await main({ ...base, LEVYRAIL_SEED_DEMO: "true" });
    expect(ran).toMatch(/^seed ok: created organizations 0/);
    expect(ran).not.toContain("example.test");
    expect(ran).not.toContain(adminUrl ?? "\u0000");
    for (const [over, pattern] of [
      [{ NODE_EXTRA_CA_CERTS: "" }, /NODE_EXTRA_CA_CERTS/],
      [{ DATABASE_URL: "postgres://r:pw@h/d" }, /DATABASE_URL must not be set/],
      [{ MIGRATION_DATABASE_URL: "" }, /MIGRATION_DATABASE_URL is required/],
    ] as const)
      await expect(main({ ...base, LEVYRAIL_SEED_DEMO: "true", ...over })).rejects.toThrow(pattern);
    expect(seedDiagnostic(new Error("postgres://u:canary@h"))).not.toMatch(/canary/);
  });
});
