// REAL POSTGRES. ADR-003 check 2 as a script (deploy spec §8): as the runtime role, on the deployed
// database, two seeded tenants are invisible to each other, nothing is visible without a tenant
// context, a write across tenants is refused, and the append-only tables are still append-only.
// Each case breaks one thing as a superuser, expects the script to say which check failed (a
// finding names a table or a check, never a row), undoes it, and expects green again. Two tenants
// and two sites are seeded (rule 16).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { runMigrations } from "../../apps/migrate/src/main.js";
import {
  APPEND_ONLY_REVIEWED,
  DEFINER_CALLABLE_REVIEWED,
  main as rlsMain,
  rlsSmoke,
} from "../checks/rls-smoke.js";
import { parseManifest, seed } from "../seed/seed.js";

const adminUrl = process.env.DATABASE_URL;
if (adminUrl === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");
const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_rls_${suffix}`;
const runtimeRole = `levyrail_rl_${suffix}`;
const workerLogin = `levyrail_rlwk_${suffix}`;
const WORKER_PASSWORD = `wk-canary-${randomBytes(12).toString("hex")}`;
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
/** The script's session: the runtime login role itself, which switches to `levyrail_app` at login. */
const runtimeUrl = () => {
  const u = new URL(urlFor(dbName));
  u.username = runtimeRole;
  u.password = runtimePassword;
  return u.toString();
};
const asRuntime = <T>(f: (c: pg.Client) => Promise<T>) => on(runtimeUrl(), f);

// demo.json has one site (the second tenant has none); rule 16 needs two sites in two tenants, so
// the test gives the second tenant a site of its own.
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
        LEVYRAIL_RUNTIME_ROLE_PASSWORD: runtimePassword,
        LEVYRAIL_WORKER_RUNTIME_ROLE: workerLogin,
        LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PASSWORD,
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

  it("both tenants own a site, so a leak of cms_sites is seen from either side", async () => {
    const n = await superuser(
      async (c) =>
        (await c.query<{ n: string }>("select count(distinct org_id)::text as n from cms_sites"))
          .rows[0]?.n,
    );
    expect(n).toBe("2");
  });

  it("a session whose login is a superuser that only switched role is a finding (session_user, not only current_user)", async () => {
    const r = await on(urlFor(dbName), async (c) => {
      await c.query("set role levyrail_app");
      return rlsSmoke(c, manifest);
    });
    expect(failures(r).join("\n")).toMatch(/session role: .*login/);
  });

  it("a COLUMN-level grant on a table without row-level security is a finding (has_table_privilege would not see it)", async () => {
    await breaks(
      "create table zz_col (id int, org_id uuid); grant select (org_id) on zz_col to levyrail_app",
      "drop table zz_col",
      /zz_col has no row-level security/,
    );
  });

  it("a column-level UPDATE grant on an append-only table is a finding", async () => {
    await breaks(
      "grant update (reason) on kill_switches to levyrail_app",
      "revoke update (reason) on kill_switches from levyrail_app",
      /append-only kill_switches: .*UPDATE, DELETE or TRUNCATE/,
    );
  });

  it("every append-only table the catalog finds is on the reviewed list, and the other way round", async () => {
    const r = await smoke();
    const seen = r
      .map((f) => /^append-only (\w+)$/.exec(f.check)?.[1])
      .filter((x): x is string => x !== undefined)
      .sort();
    expect(seen).toEqual([...APPEND_ONLY_REVIEWED].sort());
  });

  describe("auth_events_guard() (migration 0049, ADR-005 §2.8)", () => {
    // The guard may not exist yet (it arrives with 0049) or may be the real one: the test saves what
    // is there, installs a stand-in with the same name, and puts the original back afterwards.
    const stub = `create or replace function auth_events_guard() returns trigger language plpgsql as
      $$ begin raise exception 'append-only' using errcode = 'insufficient_privilege'; end $$`;
    async function withGuard(table: string, body: () => Promise<void>): Promise<void> {
      const saved = await superuser(async (c) => {
        const fn = await c.query<{ def: string }>(
          `select pg_get_functiondef(p.oid) as def from pg_proc p
            where p.proname = 'auth_events_guard' and p.pronamespace = 'public'::regnamespace`,
        );
        const trg = await c.query<{ def: string }>(
          `select pg_get_triggerdef(t.oid) as def from pg_trigger t
            where t.tgrelid = $1::regclass and t.tgname = $2`,
          [table, `${table}_append_only`],
        );
        return { fn: fn.rows[0]?.def, trg: trg.rows[0]?.def };
      });
      try {
        await superuser((c) => c.query(stub));
        await superuser((c) =>
          c.query(
            `drop trigger ${table}_append_only on ${table};
             create trigger ${table}_append_only before update or delete on ${table}
               for each row execute function auth_events_guard()`,
          ),
        );
        await body();
      } finally {
        await superuser(async (c) => {
          await c.query(`drop trigger ${table}_append_only on ${table}`);
          if (saved.trg !== undefined) await c.query(saved.trg);
          if (saved.fn !== undefined) await c.query(saved.fn);
          else await c.query("drop function auth_events_guard()");
        });
      }
    }

    it("auth_events carrying auth_events_guard() is still append-only and checked", async () => {
      await withGuard("auth_events", async () => {
        const r = await smoke();
        expect(failures(r)).toEqual([]);
        const row = r.find((f) => f.check === "append-only auth_events");
        expect(row?.ok).toBe(true);
      });
      expect(failures(await smoke())).toEqual([]);
    });

    it("the same guard on another append-only table is a finding (action_events)", async () => {
      await withGuard("action_events", async () => {
        expect(failures(await smoke()).join("\n")).toMatch(
          /append-only action_events: no append-only trigger is installed/,
        );
      });
      expect(failures(await smoke())).toEqual([]);
    });

    it("auth_events with the guard trigger disabled is still a finding", async () => {
      await withGuard("auth_events", async () => {
        await superuser((c) =>
          c.query("alter table auth_events disable trigger auth_events_append_only"),
        );
        expect(failures(await smoke()).join("\n")).toMatch(
          /append-only auth_events: .*UPDATE\/DELETE trigger/,
        );
      });
      expect(failures(await smoke())).toEqual([]);
    });

    it("auth_events with the guard but its TRUNCATE trigger gone is still a finding", async () => {
      await withGuard("auth_events", async () => {
        await superuser((c) =>
          c.query("drop trigger auth_events_append_only_truncate on auth_events"),
        );
        try {
          expect(failures(await smoke()).join("\n")).toMatch(
            /append-only auth_events: .*TRUNCATE trigger is missing or disabled/,
          );
        } finally {
          await superuser((c) =>
            c.query(
              `create trigger auth_events_append_only_truncate before truncate on auth_events
                 for each statement execute function reject_append_only_change()`,
            ),
          );
        }
      });
      expect(failures(await smoke())).toEqual([]);
    });
  });

  describe("guard_erasure_hold() (migration 0064, ADR-010 §2.2)", () => {
    it("erasure_holds carrying it is append-only and checked", async () => {
      const row = (await smoke()).find((f) => f.check === "append-only erasure_holds");
      expect(row).toMatchObject({ ok: true, detail: "triggers enabled, no change privilege" });
    });

    it("with the guard disabled, or a change privilege for the tenant role, it is a finding", async () => {
      await breaks(
        "alter table erasure_holds disable trigger erasure_holds_append_only",
        "alter table erasure_holds enable trigger erasure_holds_append_only",
        /append-only erasure_holds: .*UPDATE\/DELETE trigger/,
      );
      await breaks(
        "grant update (erased) on erasure_holds to levyrail_app",
        "revoke update (erased) on erasure_holds from levyrail_app",
        /append-only erasure_holds: .*the tenant role has UPDATE, DELETE or TRUNCATE/,
      );
    });

    it("the same guard on another append-only table is a finding (action_events)", async () => {
      await breaks(
        `drop trigger action_events_append_only on action_events;
         create trigger action_events_append_only before update or delete on action_events
           for each row execute function guard_erasure_hold()`,
        `drop trigger action_events_append_only on action_events;
         create trigger action_events_append_only before update or delete on action_events
           for each row execute function reject_append_only_change()`,
        /append-only action_events: no append-only trigger is installed/,
      );
    });
  });

  it("a parent-following policy whose parent has no row-level security is not reviewed", async () => {
    await breaks(
      "alter table parties disable row level security",
      "alter table parties enable row level security",
      /has a shape that was not reviewed/,
    );
  });

  it("kill_switches is in the visibility sweep: a policy that shows the operator's global row is a leak", async () => {
    // insert-only table: the row stays until the test database is dropped; a tenant must never see it
    await superuser((c) =>
      c.query(
        `insert into kill_switches (id, scope, state, actor_kind, actor_label, reason)
         values (gen_random_uuid(), 'global', 'on', 'operator', 'rls-smoke test', 'test row')`,
      ),
    );
    expect(failures(await smoke())).toEqual([]);
    await breaks(
      "create policy zz_open on kill_switches for select to levyrail_app using (true)",
      "drop policy zz_open on kill_switches",
      /kill_switches shows rows of another tenant/,
    );
  });

  // Added with migration 0042 (review of #627, B1; founder's rule-9 approval of 2/12/2026): the
  // case above shows the leak through the operator's GLOBAL row, which the restrictive policy
  // `kill_switches_read_user_rows` leaves to the permissive policies. This one does not depend on
  // that: a tenant's own (user) rows are what an open policy shows to another tenant, and the
  // operator's ORG rows (an account lock: label and reason) stay hidden even then.
  it("kill_switches under 0042: an open policy leaks another tenant's user rows, never the operator's org rows", async () => {
    const tenants = await superuser(async (c) => {
      const users = await c.query<{ org_id: string; user_id: string }>(
        "select distinct on (org_id) org_id::text as org_id, id::text as user_id from users order by org_id, id",
      );
      expect(users.rows.length).toBeGreaterThanOrEqual(2); // two tenants, each with a person
      for (const t of users.rows.slice(0, 2)) {
        // insert-only table: both rows stay until the test database is dropped
        await c.query(
          `insert into kill_switches (id, scope, org_id, state, actor_kind, actor_user_id, reason)
           values (gen_random_uuid(), 'org', $1::uuid, 'off', 'user', $2::uuid, 'test row of a tenant user')`,
          [t.org_id, t.user_id],
        );
        await c.query(
          `insert into kill_switches (id, scope, org_id, state, actor_kind, actor_label, reason)
           values (gen_random_uuid(), 'org', $1::uuid, 'off', 'operator', 'rls-smoke test', 'operator-only test row')`,
          [t.org_id],
        );
      }
      return users.rows.slice(0, 2);
    });
    const [a, b] = tenants;
    if (a === undefined || b === undefined) throw new Error("two tenants are needed");

    /** What the runtime role reads of `kill_switches` with tenant `me` as its context. */
    const seenBy = (me: string) =>
      asRuntime(async (c) => {
        await c.query("begin read only");
        try {
          await c.query("select set_config('app.org_id', $1, true)", [me]);
          const r = await c.query<{ operator_org: string; other_user: string; own_user: string }>(
            `select count(*) filter (where scope = 'org' and actor_kind = 'operator')::text as operator_org,
                    count(*) filter (where actor_kind = 'user' and org_id <> $1::uuid)::text as other_user,
                    count(*) filter (where actor_kind = 'user' and org_id = $1::uuid)::text as own_user
               from kill_switches`,
            [me],
          );
          return r.rows[0];
        } finally {
          await c.query("rollback");
        }
      });

    // As migrated: each tenant reads its own user rows, nobody else's, and no operator row.
    expect(failures(await smoke())).toEqual([]);
    for (const t of [a, b]) {
      const seen = await seenBy(t.org_id);
      expect([t.org_id, seen?.operator_org, seen?.other_user]).toEqual([t.org_id, "0", "0"]);
      expect(Number(seen?.own_user)).toBeGreaterThanOrEqual(1);
    }

    // An open permissive policy: the sweep still reports the table...
    await breaks(
      "create policy zz_open on kill_switches for select to levyrail_app using (true)",
      "drop policy zz_open on kill_switches",
      /kill_switches shows rows of another tenant/,
    );
    // ...and the leak is there through the user rows alone, while the operator's org rows
    // (label, reason) stay hidden behind the restrictive policy.
    await superuser((c) =>
      c.query("create policy zz_open on kill_switches for select to levyrail_app using (true)"),
    );
    try {
      for (const t of [a, b]) {
        const seen = await seenBy(t.org_id);
        expect(Number(seen?.other_user)).toBeGreaterThanOrEqual(1);
        expect([t.org_id, seen?.operator_org]).toEqual([t.org_id, "0"]);
      }
    } finally {
      await superuser((c) => c.query("drop policy zz_open on kill_switches"));
    }
    expect(failures(await smoke())).toEqual([]);
  });

  // Issue #639 (review of #627, S1): the restrictive policy of 0042 is the only thing that keeps an
  // operator's label and reason of an account lock from the locked tenant. The rows are the
  // tenant's own org's, so the sweep "rows of another tenant" cannot see them: the policy's text
  // and the rows themselves are checked.
  describe("the restrictive policy on kill_switches (0042) is pinned", () => {
    const original =
      "create policy kill_switches_read_user_rows on kill_switches as restrictive for select to levyrail_app using (scope = 'global' or actor_kind = 'user')";
    const drop = "drop policy kill_switches_read_user_rows on kill_switches";
    const operatorLock = async () =>
      superuser((c) =>
        c.query(
          `insert into kill_switches (id, scope, org_id, state, actor_kind, actor_label, reason)
           select gen_random_uuid(), 'org', o.id, 'off', 'operator', 'rls-smoke test', 'operator-only test row'
             from organizations o`,
        ),
      );

    it("removed: a finding for the policy, and a finding for the operator rows a tenant now reads", async () => {
      await operatorLock();
      const found = await breaks(
        drop,
        original,
        /restrictive policy kill_switches_read_user_rows on kill_switches is missing/,
      );
      expect(found.join("\n")).toMatch(/kill_switches shows an operator's row of an org/);
    });

    it("loosened or changed in any part: a finding", async () => {
      for (const changed of [
        "as restrictive for select to levyrail_app using (true)",
        "as restrictive for select to levyrail_app using (scope = 'global' or actor_kind in ('user', 'operator'))",
        "as restrictive for select to levyrail_app using (actor_kind = 'user')", // the shape that hid the global row
        "as restrictive for select to public using (scope = 'global' or actor_kind = 'user')",
        "as restrictive for all to levyrail_app using (scope = 'global' or actor_kind = 'user')",
      ])
        await breaks(
          `${drop}; create policy kill_switches_read_user_rows on kill_switches ${changed}`,
          `${drop}; ${original}`,
          /restrictive policy kill_switches_read_user_rows on kill_switches was changed/,
        );
      // the same text as a PERMISSIVE policy is not the restrictive one
      await breaks(
        `${drop}; create policy kill_switches_read_user_rows on kill_switches for select to levyrail_app using (scope = 'global' or actor_kind = 'user')`,
        `${drop}; ${original}`,
        /restrictive policy kill_switches_read_user_rows on kill_switches is missing/,
      );
    });

    it("a restrictive policy nobody reviewed is a finding, on any table", async () => {
      await breaks(
        "create policy zz_hide on actions as restrictive for select to levyrail_app using (true)",
        "drop policy zz_hide on actions",
        /restrictive policy zz_hide on actions was not reviewed/,
      );
    });

    // Independent review: the row check reads two more columns than the sweep does.
    it("a role that cannot read scope or actor_kind is a finding, not a crash", async () => {
      await breaks(
        "revoke select (actor_kind) on kill_switches from levyrail_app",
        "grant select (actor_kind) on kill_switches to levyrail_app",
        /kill_switches: the tenant role cannot read scope or actor_kind/,
      );
    });

    it("with the policy in place an operator's org row is there and no tenant reads it", async () => {
      await operatorLock();
      const n = await superuser((c) =>
        c.query<{ n: string }>(
          "select count(*)::text as n from kill_switches where scope = 'org' and actor_kind = 'operator'",
        ),
      );
      expect(Number(n.rows[0]?.n)).toBeGreaterThanOrEqual(2);
      const r = await smoke();
      expect(failures(r)).toEqual([]);
      expect(r.map((f) => f.check).join(" ")).toContain("restrictive policies");
    });
  });

  it("a table with an org_id the role cannot read (column grants without it) is a finding, not a crash", async () => {
    await breaks(
      "create table zz_nocol (id int, org_id uuid, secret text); alter table zz_nocol enable row level security; grant select (secret) on zz_nocol to levyrail_app",
      "drop table zz_nocol",
      /zz_nocol: .*cannot read its org_id/,
    );
  });

  it("a login that is a member of the table owner can RESET ROLE into it: a finding", async () => {
    await breaks(
      `grant postgres to ${runtimeRole}`,
      `revoke postgres from ${runtimeRole}`,
      /session role: .*owner/,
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

  it("a reviewed global table the tenant role can WRITE is a finding: no known exception is left (issue #316 is revoked by migration 0041)", async () => {
    // no line says KNOWN any more, and every global table is read-only on the migrated database
    const lines = (await smoke()).filter((f) => /^global table /.test(f.check));
    expect(lines.filter((f) => /KNOWN/.test(f.detail))).toEqual([]);
    expect(lines.every((f) => f.ok)).toBe(true);
    // the two INSERTs that were known until 0041 are findings now, like any other write privilege
    for (const t of ["fx_rates", "rule_packs"])
      await breaks(
        `grant insert on ${t} to levyrail_app`,
        `revoke insert on ${t} from levyrail_app`,
        new RegExp(`global table ${t}: .*INSERT`),
      );
    // any other write privilege, or any write on another global table, is a failure
    await breaks(
      "grant update (rate_num) on fx_rates to levyrail_app",
      "revoke update (rate_num) on fx_rates from levyrail_app",
      /global table fx_rates: .*UPDATE/,
    );
    await breaks(
      "grant insert on jurisdictions to levyrail_app",
      "revoke insert on jurisdictions from levyrail_app",
      /global table jurisdictions: .*INSERT/,
    );
    await breaks(
      "grant delete on price_tiers to levyrail_app",
      "revoke delete on price_tiers from levyrail_app",
      /global table price_tiers: .*DELETE/,
    );
  });

  it("every reviewed global table has a line, so the output shows what was examined", async () => {
    const lines = (await smoke()).filter((f) => /^global table /.test(f.check));
    expect(lines.map((f) => f.check).sort()).toEqual(
      [
        "fx_rates",
        "jurisdictions",
        "model_limits",
        "price_tiers",
        "price_versions",
        "receipt_signing_keys",
        "rule_packs",
      ].map((n) => `global table ${n}`),
    );
  });

  it("TRIGGER, REFERENCES and MAINTAIN on a global table are findings (a trigger or a table lock reaches every tenant)", async () => {
    for (const priv of ["trigger", "references"])
      await breaks(
        `grant ${priv} on jurisdictions to levyrail_app`,
        `revoke ${priv} on jurisdictions from levyrail_app`,
        new RegExp(`global table jurisdictions: .*${priv.toUpperCase()}`),
      );
    await breaks(
      "grant maintain on jurisdictions to levyrail_app",
      "revoke maintain on jurisdictions from levyrail_app",
      /global table jurisdictions: .*MAINTAIN/,
    );
  });

  it("a GRANT OPTION on INSERT into a global table is a finding (the tenant could hand the privilege to every role)", async () => {
    await breaks(
      "grant insert on fx_rates to levyrail_app with grant option",
      "revoke insert on fx_rates from levyrail_app cascade",
      /global table fx_rates: .*INSERT WITH GRANT OPTION/,
    );
  });

  it("a privilege granted to the LOGIN role (reachable with SET ROLE NONE) is a finding", async () => {
    await breaks(
      `grant insert on jurisdictions to ${runtimeRole}`,
      `revoke insert on jurisdictions from ${runtimeRole}`,
      /global table jurisdictions: .*INSERT/,
    );
  });

  it("a reviewed global table that is not in schema public is a finding, not a silent pass", async () => {
    await breaks(
      "create schema zz_moved; alter table jurisdictions set schema zz_moved",
      "alter table zz_moved.jurisdictions set schema public; drop schema zz_moved",
      /global table jurisdictions: .*not in schema public/,
    );
  });

  it("a privilege granted straight to the LOGIN role (SET ROLE NONE) on a tenant or append-only table is a finding (issue #532)", async () => {
    await breaks(
      `grant truncate on users to ${runtimeRole}`,
      `revoke truncate on users from ${runtimeRole}`,
      /login role privileges: .*users \(TRUNCATE\)/,
    );
    await breaks(
      `grant update (reason) on kill_switches to ${runtimeRole}`,
      `revoke update (reason) on kill_switches from ${runtimeRole}`,
      /login role privileges: .*kill_switches \(UPDATE\)/,
    );
    await breaks(
      `grant delete, truncate on action_events to ${runtimeRole}`,
      `revoke delete, truncate on action_events from ${runtimeRole}`,
      /login role privileges: .*action_events \(DELETE, TRUNCATE\)/,
    );
  });

  it("a COLUMN the tenant role may not read, granted to the login, is a finding although the tenant role reads other columns (kill_switches.seq, #434)", async () => {
    await breaks(
      `grant select (seq) on kill_switches to ${runtimeRole}`,
      `revoke select (seq) on kill_switches from ${runtimeRole}`,
      /login role privileges: .*kill_switches \(SELECT\)/,
    );
  });

  it("an ordinary row-level-security tenant table is compared too (DELETE and REFERENCES on users)", async () => {
    await breaks(
      `grant delete, references on users to ${runtimeRole}`,
      `revoke delete, references on users from ${runtimeRole}`,
      /login role privileges: .*users \(DELETE, REFERENCES\)/,
    );
  });

  it("a login that holds a built-in data role (pg_write_all_data) can SET ROLE into it: a finding", async () => {
    await breaks(
      `grant pg_write_all_data to ${runtimeRole}`,
      `revoke pg_write_all_data from ${runtimeRole}`,
      /login role privileges: .*membership of pg_write_all_data/,
    );
  });

  it("the login-role check says what it compared on a clean database", async () => {
    const line = (await smoke()).find((f) => f.check === "login role privileges");
    expect(line?.ok).toBe(true);
    expect(line?.detail).toMatch(/no privilege beyond levyrail_app/);
  });

  it("a new SECURITY DEFINER function the tenant role can execute is a finding until it is reviewed (the PUBLIC default EXECUTE, issue #208)", async () => {
    await breaks(
      "create function zz_definer() returns int language sql security definer set search_path = pg_catalog, pg_temp as 'select 1'",
      "drop function zz_definer()",
      /definer function zz_definer\(\): .*not on the reviewed list/,
    );
  });

  it("a SECURITY DEFINER PROCEDURE with the PUBLIC default EXECUTE is a finding (CALL runs it with the owner's rights)", async () => {
    await breaks(
      "create procedure zz_proc() language sql security definer set search_path = pg_catalog, pg_temp as 'select 1'",
      "drop procedure zz_proc()",
      /definer function zz_proc\(\): .*not on the reviewed list/,
    );
  });

  it("a new OVERLOAD of a reviewed name is not reviewed: the list is keyed by signature", async () => {
    await breaks(
      "create function find_api_key(int) returns int language sql security definer set search_path = pg_catalog, pg_temp as 'select 1'",
      "drop function find_api_key(int)",
      /definer function find_api_key\(integer\): .*not on the reviewed list/,
    );
  });

  it("a callable SECURITY DEFINER function without a pinned search_path (pg_temp last) is a finding (checklist, escape #208)", async () => {
    await breaks(
      "create function zz_path() returns int language sql security definer as 'select 1'",
      "drop function zz_path()",
      /definer function zz_path\(\): zz_path\(\): no search_path with pg_temp last/,
    );
    await breaks(
      "create function zz_path2() returns int language sql security definer set search_path = pg_temp, pg_catalog as 'select 1'",
      "drop function zz_path2()",
      /definer function zz_path2\(\): zz_path2\(\): no search_path with pg_temp last/,
    );
  });

  it("a REVIEWED SECURITY DEFINER function that loses its search_path pin is a finding", async () => {
    const was = await superuser((c) =>
      c.query<{ cfg: string }>(
        "select proconfig[1] as cfg from pg_proc where proname = 'take_action_quota'",
      ),
    );
    const cfg = was.rows[0]?.cfg ?? "";
    expect(cfg).toMatch(/^search_path=/);
    const value = cfg.slice("search_path=".length);
    await breaks(
      "alter function take_action_quota(integer) reset search_path",
      `alter function take_action_quota(integer) set search_path = ${value}`,
      /definer function take_action_quota\(integer\): take_action_quota\(integer\): no search_path/,
    );
  });

  it("every tenant-callable SECURITY DEFINER function the catalog finds is on the reviewed list, and the other way round", async () => {
    const r = await asRuntime(async (c) => {
      const q = await c.query<{ sig: string }>(
        `select p.proname || '(' || oidvectortypes(p.proargtypes) || ')' as sig
           from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef
            and p.prokind in ('f', 'p') and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
            and has_function_privilege(current_user, p.oid, 'EXECUTE') order by 1`,
      );
      return q.rows.map((x) => x.sig);
    });
    expect(r).toEqual([...DEFINER_CALLABLE_REVIEWED].sort());
  });

  it("an event_trigger function cannot be called, so it is not a finding", async () => {
    await superuser((c) =>
      c.query(
        "create function zz_evt() returns event_trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as 'begin null; end'",
      ),
    );
    try {
      expect(failures(await smoke())).toEqual([]);
    } finally {
      await superuser((c) => c.query("drop function zz_evt()"));
    }
  });

  it("CREATE or TEMP on the database for the tenant role or its login is a finding (a schema named after the role would shadow public)", async () => {
    const db = dbName;
    await breaks(
      `grant create on database ${db} to levyrail_app`,
      `revoke create on database ${db} from levyrail_app`,
      /database: .*tenant role has CREATE/,
    );
    await breaks(
      `grant temporary on database ${db} to ${runtimeRole}`,
      `revoke temporary on database ${db} from ${runtimeRole}`,
      /database: .*login role has TEMPORARY/,
    );
  });

  it("a trigger function with the PUBLIC default EXECUTE is not callable, so it is not a finding", async () => {
    await superuser((c) =>
      c.query(
        "create function zz_trig() returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as 'begin return new; end'",
      ),
    );
    try {
      expect(failures(await smoke())).toEqual([]);
    } finally {
      await superuser((c) => c.query("drop function zz_trig()"));
    }
  });

  it("EXECUTE on a SECURITY DEFINER function granted straight to the LOGIN role (org_of bypasses row-level security) is a finding", async () => {
    await breaks(
      `grant execute on function org_of(regclass, uuid) to ${runtimeRole}`,
      `revoke execute on function org_of(regclass, uuid) from ${runtimeRole}`,
      /definer function org_of\(regclass, uuid\): .*login role/,
    );
  });

  it("a sequence the tenant role or its login can use is a finding (setval on a shared sequence reaches every tenant)", async () => {
    await breaks(
      "grant usage, update on sequence kill_switches_seq_seq to levyrail_app",
      "revoke all on sequence kill_switches_seq_seq from levyrail_app",
      /sequence kill_switches_seq_seq: .*UPDATE/,
    );
    await breaks(
      `grant select on sequence kill_switches_seq_seq to ${runtimeRole}`,
      `revoke all on sequence kill_switches_seq_seq from ${runtimeRole}`,
      /sequence kill_switches_seq_seq: .*login role.*SELECT/,
    );
  });

  it("CREATE on schema public, or USAGE on the migration schema, for the tenant role or its login is a finding", async () => {
    await breaks(
      "grant create on schema public to levyrail_app",
      "revoke create on schema public from levyrail_app",
      /schema public: .*CREATE/,
    );
    await breaks(
      `grant create on schema public to ${runtimeRole}`,
      `revoke create on schema public from ${runtimeRole}`,
      /schema public: .*login role.*CREATE/,
    );
    await breaks(
      "grant usage on schema drizzle to levyrail_app",
      "revoke usage on schema drizzle from levyrail_app",
      /schema drizzle: .*USAGE/,
    );
  });

  it("the new checks say what they examined on a clean database", async () => {
    const r = await smoke();
    for (const name of ["definer functions", "sequences", "schemas"]) {
      const line = r.find((f) => f.check === name);
      expect(line?.ok).toBe(true);
    }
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

describe("rls-smoke entry point (no PostgreSQL needed)", () => {
  it("needs the runtime URL, refuses the migration URL", async () => {
    expect((await rlsMain({})).code).toBe(2);
    expect((await rlsMain({ DATABASE_URL: "" })).code).toBe(2);
    const both = await rlsMain({
      DATABASE_URL: "postgres://u:p@127.0.0.1:1/d",
      MIGRATION_DATABASE_URL: "postgres://o:p@127.0.0.1:1/d",
    });
    expect(both.code).toBe(2);
    expect(both.lines.join("\n")).toMatch(/MIGRATION_DATABASE_URL is set/);
  });

  it("a connection that cannot be made prints a fixed line and no host, user or password, exit 1", () => {
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", resolve(import.meta.dirname, "../checks/rls-smoke.ts")],
      {
        encoding: "utf8",
        cwd: resolve(import.meta.dirname, ".."),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "/",
          DATABASE_URL: "postgres://canary-user:canary-password@127.0.0.1:1/canary-db",
        },
      },
    );
    expect(r.status).toBe(1);
    expect(r.stderr.trim()).toBe("rls-smoke: stopped (details withheld)");
    expect(r.stdout + r.stderr).not.toMatch(/canary|127\.0\.0\.1/);
  });
});
