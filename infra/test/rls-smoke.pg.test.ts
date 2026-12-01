// REAL POSTGRES. ADR-003 check 2 as a script (deploy spec §8): as the runtime role, on the deployed
// database, two seeded tenants are invisible to each other, nothing is visible without a tenant
// context, a write across tenants is refused, and the append-only tables are still append-only.
// Each case breaks one thing as a superuser, expects the script to say which check failed (a
// finding names a table or a check, never a row), undoes it, and expects green again. Two tenants
// and two sites are seeded (rule 16).
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { runMigrations } from "../../apps/migrate/src/main.js";
import { rlsSmoke } from "../checks/rls-smoke.js";
import { parseManifest, seed } from "../seed/seed.js";

const adminUrl = process.env.DATABASE_URL;
if (adminUrl === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");
const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_rls_${suffix}`;
const runtimeRole = `levyrail_rl_${suffix}`;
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
/** The script's session: a pooled runtime session runs as `levyrail_app`. */
const asRuntime = <T>(f: (c: pg.Client) => Promise<T>) =>
  on(urlFor(dbName), async (c) => {
    await c.query("set role levyrail_app");
    return f(c);
  });

const manifest = parseManifest(
  readFileSync(resolve(import.meta.dirname, "../seed/demo.json"), "utf8"),
);
const env = {
  LEVYRAIL_DEMO_BLOG_URL: "https://blog.demo.example.test",
  LEVYRAIL_DEMO_BLOG_DRAFTS: "101,102",
};
const smoke = (m = manifest) => asRuntime((c) => rlsSmoke(c, m));
const failures = (r: { ok: boolean; check: string; detail: string }[]) =>
  r.filter((f) => !f.ok).map((f) => `${f.check}: ${f.detail}`);

describe.skipIf(adminUrl === undefined)("rls-smoke (real PostgreSQL, two seeded tenants)", () => {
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
        LEVYRAIL_RUNTIME_ROLE_PASSWORD: `rt-${randomBytes(12).toString("hex")}`,
      }),
    );
    await superuser((c) => seed(c, manifest, env));
  }, 180_000);
  afterAll(async () => {
    await on(urlFor("postgres"), async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      await c.query(`drop role if exists ${runtimeRole}`);
    });
  });

  /** Breaks one thing, expects a finding that matches, undoes it, expects green. */
  async function breaks(apply: string, undo: string, check: RegExp): Promise<string[]> {
    await superuser((c) => c.query(apply));
    let found: string[];
    try {
      found = failures(await smoke());
      expect(found.join("\n")).toMatch(check);
    } finally {
      await superuser((c) => c.query(undo));
    }
    expect(failures(await smoke())).toEqual([]);
    return found;
  }

  it("passes on the migrated, seeded database, and says what it looked at", async () => {
    const r = await smoke();
    expect(failures(r)).toEqual([]);
    const text = r.map((f) => f.check).join(" ");
    for (const part of [
      "session role",
      "visibility eurovn",
      "visibility sample",
      "no context",
      "cross-tenant write",
      "append-only",
    ])
      expect(text).toContain(part);
    expect(r.every((f) => f.ok)).toBe(true);
  });

  it("leaves nothing behind: the same rows before and after (every statement is rolled back)", async () => {
    const count = () =>
      superuser(async (c) =>
        JSON.stringify(
          (
            await c.query(
              "select (select count(*) from organizations) o, (select count(*) from users) u",
            )
          ).rows,
        ),
      );
    const before = await count();
    await smoke();
    expect(await count()).toBe(before);
  });

  it("a session that is not the tenant role (a superuser) is the first finding", async () => {
    const r = await on(urlFor(dbName), (c) => rlsSmoke(c, manifest));
    expect(failures(r).join("\n")).toMatch(/session role/);
  });

  it("row-level security switched off on a tenant table is a leak, named by table", async () => {
    const found = await breaks(
      "alter table cms_sites disable row level security",
      "alter table cms_sites enable row level security",
      /visibility .*cms_sites/,
    );
    expect(found.join("\n")).not.toMatch(/blog\.demo\.example\.test/);
  });

  it("a permissive policy that shows another tenant's rows is a leak", async () => {
    await breaks(
      "create policy zz_leak on budgets for select using (true)",
      "drop policy zz_leak on budgets",
      /visibility .*budgets/,
    );
  });

  it("a policy that shows rows when NO tenant context is set is a leak of the no-context run", async () => {
    await breaks(
      "create policy zz_nocontext on budgets for select using (app_current_org_id() is null)",
      "drop policy zz_nocontext on budgets",
      /no context: .*budgets shows rows of another tenant/,
    );
  });

  it("row-level security switched off on a table WITHOUT an org_id column is a finding (review: evidence, observations, agents...)", async () => {
    for (const table of ["evidence", "observations", "agents", "party_tax_ids", "tax_id_checks"])
      await breaks(
        `alter table ${table} disable row level security`,
        `alter table ${table} enable row level security`,
        new RegExp(`${table} has no row-level security`),
      );
  });

  it("a permissive policy on a table that holds no rows is still a finding: every policy has a reviewed shape", async () => {
    for (const table of ["actions", "evidence", "approvals"])
      await breaks(
        `create policy zz_open on ${table} for select using (true)`,
        `drop policy zz_open on ${table}`,
        new RegExp(`policy zz_open on ${table} has a shape that was not reviewed`),
      );
  });

  it("the kill-switch read policy (migration 0037) is reviewed as exactly 'not global, and of a visible org'", async () => {
    const original =
      "create policy kill_switches_read on kill_switches for select to levyrail_app using (scope <> 'global' and app_org_visible(org_id))";
    for (const loose of [
      "scope <> 'global'", // every org's rows
      "scope <> 'global' or app_org_visible(org_id)",
    ])
      await breaks(
        `drop policy kill_switches_read on kill_switches; create policy kill_switches_read on kill_switches for select to levyrail_app using (${loose})`,
        `drop policy kill_switches_read on kill_switches; ${original}`,
        /policy kill_switches_read on kill_switches has a shape that was not reviewed/,
      );
  });

  it("an insert policy is reviewed only as 'the row belongs to the current org' (migration 0031, policies_write)", async () => {
    // accepted: the shape of policies_write, on a table with an org_id column
    await superuser((c) =>
      c.query(
        "create policy zz_ok on actions for insert with check (org_id = app_current_org_id())",
      ),
    );
    try {
      expect(failures(await smoke())).toEqual([]);
    } finally {
      await superuser((c) => c.query("drop policy zz_ok on actions"));
    }
    // not accepted: anything that is not that exact check, whatever the statement
    for (const [name, statement] of [
      ["zz_any", "for insert with check (true)"],
      ["zz_notnull", "for insert with check (org_id is not null)"],
      ["zz_or", "for insert with check (org_id = app_current_org_id() or true)"],
      ["zz_select", "for select using (org_id = app_current_org_id())"],
      ["zz_all", "for all using (true) with check (org_id = app_current_org_id())"],
    ] as const)
      await breaks(
        `create policy ${name} on actions ${statement}`,
        `drop policy ${name} on actions`,
        new RegExp(`policy ${name} on actions has a shape that was not reviewed`),
      );
  });

  it("a table without org_id and without row-level security that the role can use is a finding unless it is a reviewed global table", async () => {
    await breaks(
      "create table zz_global (id int); grant select on zz_global to levyrail_app",
      "drop table zz_global",
      /zz_global has no row-level security and is not a reviewed global table/,
    );
  });

  it("a view the role can read is a finding (it would run with its owner's rights), unless it is security_invoker", async () => {
    await breaks(
      "create view zz_view as select 1 as one; grant select on zz_view to levyrail_app",
      "drop view zz_view",
      /zz_view is a view the tenant role can read/,
    );
    await superuser((c) =>
      c.query(
        "create view zz_view_inv with (security_invoker = true) as select 1 as one; grant select on zz_view_inv to levyrail_app",
      ),
    );
    try {
      expect(failures(await smoke())).toEqual([]);
    } finally {
      await superuser((c) => c.query("drop view zz_view_inv"));
    }
  });

  it("a probe write that fails for another reason than row-level security is inconclusive, not a pass", async () => {
    await breaks(
      // The policy lets row-level security pass (it is a finding of its own), so only the constraint stops the row.
      `create policy zz_ins on users for insert with check (true);
       alter table users add constraint zz_never check (display_name <> 'rls-smoke') not valid`,
      "drop policy zz_ins on users; alter table users drop constraint zz_never",
      /cross-tenant write: inconclusive \(SQLSTATE 23514\)/,
    );
  });

  it("an append-only table outside the first seven loses its row trigger: found (action_events, rule 3)", async () => {
    await breaks(
      "drop trigger action_events_append_only on action_events",
      `create trigger action_events_append_only before update or delete on action_events
         for each row execute function reject_append_only_change()`,
      /append-only action_events: no append-only trigger is installed/,
    );
  });

  it("a tenant table with no row-level security that the runtime role can read is a finding", async () => {
    await breaks(
      "create table zz_open (id int, org_id uuid); grant select on zz_open to levyrail_app",
      "drop table zz_open",
      /zz_open.*no row-level security/,
    );
  });

  it("a write into another tenant is refused; if it is accepted, that is a finding", async () => {
    await breaks(
      "alter table users disable row level security",
      "alter table users enable row level security",
      /cross-tenant write/,
    );
  });

  it("a tenant that was never seeded is a finding, not a vacuous pass", async () => {
    const ghost = parseManifest(
      JSON.stringify({
        ...JSON.parse(readFileSync(resolve(import.meta.dirname, "../seed/demo.json"), "utf8")),
        tenants: [
          ...(
            JSON.parse(readFileSync(resolve(import.meta.dirname, "../seed/demo.json"), "utf8")) as {
              tenants: unknown[];
            }
          ).tenants,
          {
            key: "ghost",
            account: { name: "Ghost account" },
            client: { name: "Ghost client" },
            users: [],
            agents: [],
            budget: { currency: "USD", limitMicros: "1" },
            sites: [],
          },
        ],
      }),
    );
    expect(failures(await smoke(ghost)).join("\n")).toMatch(/visibility ghost.*not found.*seed/);
  });

  it("an append-only table that lost BOTH triggers is still found, from the reviewed list", async () => {
    await breaks(
      "drop trigger raw_events_append_only on raw_events; drop trigger raw_events_append_only_truncate on raw_events",
      `create trigger raw_events_append_only before update or delete on raw_events
         for each row execute function reject_append_only_change();
       create trigger raw_events_append_only_truncate before truncate on raw_events
         for each statement execute function reject_append_only_change()`,
      /append-only raw_events: no append-only trigger is installed/,
    );
  });

  it("append-only: a disabled row trigger, a missing truncate trigger, or an UPDATE grant is a finding", async () => {
    await breaks(
      "alter table raw_events disable trigger raw_events_append_only",
      "alter table raw_events enable trigger raw_events_append_only",
      /append-only.*raw_events/,
    );
    await breaks(
      "drop trigger raw_events_append_only_truncate on raw_events",
      `create trigger raw_events_append_only_truncate before truncate on raw_events
         for each statement execute function reject_append_only_change()`,
      /append-only.*raw_events/,
    );
    await breaks(
      "grant update on observations to levyrail_app",
      "revoke update on observations from levyrail_app",
      /append-only.*observations/,
    );
  });
});
