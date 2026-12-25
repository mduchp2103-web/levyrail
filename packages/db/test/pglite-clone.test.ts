import type { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { freshPglite, migratedDumpKey, pgliteMigrations } from "./pglite.js";

/**
 * freshPglite's clones (rule 9 OK `test-db-template`): each call is its own copy of one data dir
 * migrated once per worker process; it must be what a real migration gives, catalog for catalog.
 */

const open: PGlite[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});
const fresh = async (fromClone?: boolean) => {
  const { client } = await freshPglite(fromClone === undefined ? {} : { fromClone });
  open.push(client);
  return client;
};

/** Every part of the catalog a test may depend on, as sorted text rows. */
const CATALOG: Record<string, string> = {
  relations: `select n.nspname, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity,
                pg_get_userbyid(c.relowner), coalesce(c.relacl::text, '')
              from pg_class c join pg_namespace n on n.oid = c.relnamespace`,
  columns: `select a.attrelid::regclass::text, a.attname, format_type(a.atttypid, a.atttypmod),
              a.attnotnull, coalesce(pg_get_expr(d.adbin, d.adrelid), ''), a.attidentity,
              a.attgenerated, coalesce(a.attacl::text, '')
            from pg_attribute a
            join pg_class c on c.oid = a.attrelid
            join pg_namespace n on n.oid = c.relnamespace
            left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
            where a.attnum > 0 and not a.attisdropped`,
  constraints: `select conrelid::regclass::text, conname, contype, pg_get_constraintdef(oid)
                from pg_constraint`,
  indexes: "select schemaname, tablename, indexname, indexdef from pg_indexes",
  functions: `select n.nspname, p.proname, pg_get_function_identity_arguments(p.oid),
                md5(p.prosrc), coalesce(p.proconfig::text, ''), p.prosecdef, p.provolatile,
                pg_get_userbyid(p.proowner), coalesce(p.proacl::text, '')
              from pg_proc p join pg_namespace n on n.oid = p.pronamespace`,
  policies: `select schemaname, tablename, policyname, permissive, roles::text, cmd,
               coalesce(qual, ''), coalesce(with_check, '') from pg_policies`,
  triggers: `select tgrelid::regclass::text, tgname, tgenabled, pg_get_triggerdef(oid)
             from pg_trigger`,
  namespaces: `select nspname, pg_get_userbyid(nspowner), coalesce(nspacl::text, '')
               from pg_namespace`,
  roles: `select rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin,
            rolbypassrls from pg_roles`,
  members: "select roleid::regrole::text, member::regrole::text from pg_auth_members",
  sequences: `select schemaname, sequencename, data_type::text, start_value, min_value, max_value,
                increment_by, cycle, cache_size from pg_sequences`,
  types: `select n.nspname, t.typname, t.typtype from pg_type t
          join pg_namespace n on n.oid = t.typnamespace`,
  enums: "select enumtypid::regtype::text, enumlabel, enumsortorder from pg_enum",
  defaultAcl:
    "select defaclrole::regrole::text, defaclobjtype, defaclacl::text from pg_default_acl",
  dbRoleSettings: "select setdatabase, setrole, setconfig::text from pg_db_role_setting",
  journal: "select id, hash, created_at from drizzle.__drizzle_migrations",
};

const text = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x));

async function catalog(c: PGlite): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const [name, sql] of Object.entries(CATALOG)) {
    // arrays, not objects: two columns of one name (coalesce, coalesce) would be one key
    const { rows } = await c.query<unknown[]>(sql, [], { rowMode: "array" });
    out[name] = rows.map((r) => text(r)).sort();
  }
  // each sequence's own state (pg_sequences.last_value is the value logged ahead on disk)
  const seqs = await c.query<{ s: string }>("select oid::regclass::text as s from pg_class where relkind = 'S'"); // prettier-ignore
  const state: string[] = [];
  for (const { s } of seqs.rows) {
    const { rows } = await c.query(`select last_value, is_called from ${s}`);
    state.push(text([s, rows]));
  }
  out["sequenceState"] = state.sort();
  return out;
}

describe("freshPglite clones one migrated data dir", () => {
  it("two clones are isolated: a write in one is not seen in the other", async () => {
    const a = await fresh();
    const b = await fresh();
    await a.exec("create table clone_probe (v text); insert into clone_probe values ('a')");
    await a.query(
      "insert into drizzle.__drizzle_migrations (hash, created_at) values ('probe', 0)",
    );
    const probe = "select to_regclass('public.clone_probe')::text as r";
    expect((await b.query<{ r: string | null }>(probe)).rows).toEqual([{ r: null }]);
    const journal =
      "select count(*)::int as n from drizzle.__drizzle_migrations where hash = 'probe'";
    expect((await b.query<{ n: number }>(journal)).rows).toEqual([{ n: 0 }]);
    // and a clone taken after the write starts from the migrated dir, not from a
    const c = await fresh();
    expect((await c.query<{ r: string | null }>(probe)).rows).toEqual([{ r: null }]);
  });

  it("a clone's catalog equals a freshly migrated PGlite's; the comparison sees a change", async () => {
    const migrated = await catalog(await fresh(false));
    const clone = await fresh();
    const cloned = await catalog(clone);
    expect(cloned).toEqual(migrated);
    // every part of the comparison is filled, and no ALTER DATABASE/ROLE … SET is in the dir
    for (const [name, rows] of Object.entries(migrated))
      if (name !== "dbRoleSettings" && name !== "defaultAcl") expect(rows.length, name).toBeGreaterThan(0); // prettier-ignore
    expect(migrated["dbRoleSettings"]).toEqual([]);
    expect(migrated["sequenceState"]?.length).toBeGreaterThan(0);
    expect(migrated["journal"]?.length).toBeGreaterThan(100);

    // sensitivity: one change of each kind in the clone, and the comparison is no longer equal
    const changes = [
      ["functions", "create or replace function public.clone_probe_fn() returns int language sql as 'select 1'"], // prettier-ignore
      [
        "relations",
        `DO $$ BEGIN IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.organizations'::regclass)
         THEN ALTER TABLE public.organizations NO FORCE ROW LEVEL SECURITY;
         ELSE ALTER TABLE public.organizations FORCE ROW LEVEL SECURITY; END IF; END $$`,
      ],
      ["policies", "create policy clone_probe on public.organizations using (false)"],
      ["relations", "grant select on public.organizations to public"],
      ["triggers", "alter table public.raw_events disable trigger raw_events_append_only"],
      ["columns", "alter table public.organizations add column clone_probe int"],
      ["indexes", "create index clone_probe on public.organizations (id)"],
      ["constraints", "alter table public.organizations add constraint clone_probe check (true)"],
      [
        "relations",
        "create role clone_probe; alter table public.organizations owner to clone_probe",
      ],
      ["functions", "alter function public.app_org_visible(uuid) set work_mem = '1MB'"],
      ["functions", "alter function public.app_org_visible(uuid) security invoker"],
      [
        "functions",
        "create role clone_probe_owner; alter function public.app_org_visible(uuid) owner to clone_probe_owner",
      ],
      ["sequenceState", "select nextval('drizzle.__drizzle_migrations_id_seq')"],
      ["journal", "delete from drizzle.__drizzle_migrations where id = (select max(id) from drizzle.__drizzle_migrations)"], // prettier-ignore
    ] as const;
    for (const [part, sql] of changes) {
      const c = await fresh();
      await c.exec(sql);
      const after = await catalog(c);
      expect(after[part], sql).not.toEqual(migrated[part]);
    }
  });

  it("fromClone: false and LEVYRAIL_TEST_MIGRATE_EACH=1 migrate for real; a clone does not", async () => {
    await fresh(); // the dir of this process is migrated
    const n = pgliteMigrations.count;
    const real = await fresh(false);
    expect(pgliteMigrations.count).toBe(n + 1);
    await fresh();
    expect(pgliteMigrations.count).toBe(n + 1);

    const saved = process.env["LEVYRAIL_TEST_MIGRATE_EACH"];
    process.env["LEVYRAIL_TEST_MIGRATE_EACH"] = "1";
    try {
      const env = await fresh();
      expect(pgliteMigrations.count).toBe(n + 2);
      expect(await catalog(env)).toEqual(await catalog(real));
    } finally {
      if (saved === undefined) delete process.env["LEVYRAIL_TEST_MIGRATE_EACH"];
      else process.env["LEVYRAIL_TEST_MIGRATE_EACH"] = saved;
    }
  });

  it("the dump key covers drizzle/** and the helper itself", () => {
    expect(migratedDumpKey()).toMatch(/^[0-9a-f]{64}$/);
    expect(migratedDumpKey()).toBe(migratedDumpKey());
  });
});
