// REAL POSTGRES. rls-smoke and the reviewed `USING (true)` read of a global table (ADR-023 §6;
// levyrail#1470). The anchor batches table is global (no org_id, only hashes and a count), has
// row-level security on and one `FOR SELECT TO levyrail_app USING (true)` policy. The smoke check
// accepts that one policy by table AND policy name, and nothing wider: the same text on another
// table or under another name, for another command or role, or on a table that has an org_id, stays
// a finding. The table is created here by hand (its migration is a later PR). Two tenants and two
// sites are seeded as in rls-smoke.pg.test.ts (rule 16).
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { runMigrations } from "../../apps/migrate/src/main.js";
import { GLOBAL_READ_REVIEWED, rlsSmoke } from "../checks/rls-smoke.js";
import { parseManifest, seed } from "../seed/seed.js";

const adminUrl = process.env.DATABASE_URL;
if (adminUrl === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");
const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_rlsg_${suffix}`;
const runtimeRole = `levyrail_rg_${suffix}`;
const workerLogin = `levyrail_rgwk_${suffix}`;
const workerPassword = `wk-${randomBytes(12).toString("hex")}`;
const runtimePassword = `rt-${randomBytes(12).toString("hex")}`;
const urlFor = (database: string) => {
  const u = new URL(adminUrl ?? "postgres://x@localhost/x");
  u.pathname = `/${database}`;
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
const superuser = <T>(f: (c: pg.Client) => Promise<T>) => on(urlFor(dbName), f);
const runtimeUrl = () => {
  const u = new URL(urlFor(dbName));
  u.username = runtimeRole;
  u.password = runtimePassword;
  return u.toString();
};

const demo = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../seed/demo.json"), "utf8"),
) as { tenants: { key: string; sites: unknown[] }[] };
const sampleTenant = demo.tenants.find((t) => t.key === "sample");
if (sampleTenant === undefined) throw new Error("demo.json has no sample tenant");
sampleTenant.sites = [
  {
    key: "blog",
    urlEnv: "LEVYRAIL_DEMO_SAMPLE_URL",
    draftsEnv: "LEVYRAIL_DEMO_SAMPLE_DRAFTS",
    credentialRef: "WP_SAMPLE_BLOG",
  },
];
const manifest = parseManifest(JSON.stringify(demo));
const env = {
  LEVYRAIL_DEMO_BLOG_URL: "https://blog.demo.example.test",
  LEVYRAIL_DEMO_BLOG_DRAFTS: "101,102",
  LEVYRAIL_DEMO_SAMPLE_URL: "https://sample.demo.example.test",
  LEVYRAIL_DEMO_SAMPLE_DRAFTS: "201",
};
const smoke = () => on(runtimeUrl(), (c) => rlsSmoke(c, manifest));
const findings = async () =>
  (await smoke()).filter((f) => !f.ok).map((f) => `${f.check}: ${f.detail}`);

/** A global table as ADR-023 §6 describes it: no org_id, row-level security on, read by the tenant role. */
const globalTable = (table: string) => `
  create table public.${table} (id bigint primary key, root text not null, leaves integer not null);
  alter table public.${table} enable row level security;
  grant select on public.${table} to levyrail_app;`;
const dropTable = (table: string) => `drop table if exists public.${table}`;
const READ = "receipt_anchor_batches";
const READ_POLICY = "receipt_anchor_batches_read";

describe.skipIf(adminUrl === undefined)("rls-smoke: the reviewed global read policy", () => {
  beforeAll(async () => {
    await on(urlFor("postgres"), async (c) => {
      await c.query(
        `do $$ begin begin create role levyrail_app nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end; end $$`,
      );
      await c.query(`create database ${dbName}`);
    });
    await runMigrations(
      loadMigrateConfig({
        LEVYRAIL_ENV: "production",
        MIGRATION_DATABASE_URL: urlFor(dbName),
        LEVYRAIL_RUNTIME_ROLE: runtimeRole,
        LEVYRAIL_RUNTIME_ROLE_PASSWORD: runtimePassword,
        LEVYRAIL_WORKER_RUNTIME_ROLE: workerLogin,
        LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: workerPassword,
      }),
    );
    await superuser((c) => seed(c, manifest, env));
  }, 180_000);
  afterAll(async () => {
    await on(urlFor("postgres"), async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      await c.query(`drop role if exists ${runtimeRole}`);
      await c.query(`drop role if exists ${workerLogin}`);
    });
  });

  /** Sets one thing up as a superuser, reads the findings, always tears it down, expects green again. */
  async function with_(setup: string, teardown: string): Promise<string[]> {
    await superuser((c) => c.query(setup));
    let found: string[];
    try {
      found = await findings();
    } finally {
      await superuser((c) => c.query(teardown));
    }
    expect(await findings()).toEqual([]);
    return found;
  }

  it("the list holds exactly the anchor batches read policy, by table and policy name", () => {
    expect(GLOBAL_READ_REVIEWED).toEqual([{ tbl: READ, name: READ_POLICY }]);
  });

  it("the reviewed table with the reviewed policy is no finding, and is counted as a policy", async () => {
    await superuser((c) =>
      c.query(
        `${globalTable(READ)} create policy ${READ_POLICY} on public.${READ} for select to levyrail_app using (true);`,
      ),
    );
    try {
      expect(await findings()).toEqual([]);
      const policies = (await smoke()).find((f) => f.check === "policies");
      expect(policies?.ok).toBe(true);
    } finally {
      await superuser((c) => c.query(dropTable(READ)));
    }
  });

  it("the same policy text on another table is a finding (it was reviewed by name)", async () => {
    const found = await with_(
      `${globalTable("zz_open_global")} create policy zz_open_read on public.zz_open_global for select to levyrail_app using (true);`,
      dropTable("zz_open_global"),
    );
    expect(found.join("\n")).toMatch(
      /policy zz_open_read on zz_open_global has a shape that was not reviewed/,
    );
  });

  it("the reviewed table under another policy name is a finding", async () => {
    const found = await with_(
      `${globalTable(READ)} create policy zz_other_name on public.${READ} for select to levyrail_app using (true);`,
      dropTable(READ),
    );
    expect(found.join("\n")).toMatch(
      new RegExp(`policy zz_other_name on ${READ} has a shape that was not reviewed`),
    );
  });

  it("the reviewed name for ALL commands is a finding: its USING would cover writes too", async () => {
    const found = await with_(
      `${globalTable(READ)} grant insert on public.${READ} to levyrail_app;
       create policy ${READ_POLICY} on public.${READ} for all to levyrail_app using (true);`,
      dropTable(READ),
    );
    expect(found.join("\n")).toMatch(
      new RegExp(`policy ${READ_POLICY} on ${READ} has a shape that was not reviewed`),
    );
  });

  it("the reviewed name granted to PUBLIC instead of the tenant role is a finding", async () => {
    const found = await with_(
      `${globalTable(READ)} create policy ${READ_POLICY} on public.${READ} for select to public using (true);`,
      dropTable(READ),
    );
    expect(found.join("\n")).toMatch(
      new RegExp(`policy ${READ_POLICY} on ${READ} has a shape that was not reviewed`),
    );
  });

  it("the reviewed name with a condition other than true is a finding", async () => {
    const found = await with_(
      `${globalTable(READ)} create policy ${READ_POLICY} on public.${READ} for select to levyrail_app using (leaves > 0);`,
      dropTable(READ),
    );
    expect(found.join("\n")).toMatch(
      new RegExp(`policy ${READ_POLICY} on ${READ} has a shape that was not reviewed`),
    );
  });

  it("the reviewed name on a table that has an org_id is a finding: a `true` read would show every tenant's rows", async () => {
    const found = await with_(
      `create table public.${READ} (id bigint primary key, org_id uuid not null, root text not null);
       alter table public.${READ} enable row level security;
       grant select on public.${READ} to levyrail_app;
       create policy ${READ_POLICY} on public.${READ} for select to levyrail_app using (true);`,
      dropTable(READ),
    );
    expect(found.join("\n")).toMatch(
      new RegExp(`policy ${READ_POLICY} on ${READ} has a shape that was not reviewed`),
    );
  });

  it("the reviewed table with row-level security switched off is a finding, whatever its policy says", async () => {
    const found = await with_(
      `${globalTable(READ)} create policy ${READ_POLICY} on public.${READ} for select to levyrail_app using (true);
       alter table public.${READ} disable row level security;`,
      dropTable(READ),
    );
    expect(found.join("\n")).toMatch(new RegExp(`${READ} has no row-level security`));
  });

  it("an extra permissive policy on the reviewed table is judged on its own and is a finding", async () => {
    const found = await with_(
      `${globalTable(READ)}
       create policy ${READ_POLICY} on public.${READ} for select to levyrail_app using (true);
       grant insert on public.${READ} to levyrail_app;
       create policy zz_extra_insert on public.${READ} for insert to levyrail_app with check (true);`,
      dropTable(READ),
    );
    expect(found.join("\n")).toMatch(
      new RegExp(`policy zz_extra_insert on ${READ} has a shape that was not reviewed`),
    );
    expect(found.join("\n")).not.toMatch(new RegExp(`policy ${READ_POLICY} on`));
  });
});
