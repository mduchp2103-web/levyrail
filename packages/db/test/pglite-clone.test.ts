import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  dumpKeyOf,
  freshPglite,
  migratedDumpKey,
  migrationFiles,
  pgliteMigrations,
} from "./pglite.js";

/**
 * freshPglite's clones (rule 9 OK `test-db-template`): each call is its own copy of one data dir
 * migrated once per test file's module instance (vitest isolates each file); it must be what a
 * real migration gives, catalog for catalog, seed row for seed row, setting for setting.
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

/**
 * A column default read from the clock or a random source (recorded_at default now(), …): two
 * real migrations already differ there, so seed rows are compared without such columns.
 */
const VOLATILE_DEFAULT = String.raw`(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday|random|gen_random_uuid|uuid_generate_v\w*)\s*\(|current_(timestamp|date|time)|localtime`;

/** One query per user table: its row count and the md5 of its sorted rows as json. */
const SEED_QUERIES = String.raw`select format(
    'select %L, count(*)::int, md5(coalesce(string_agg(r, E''\n'' order by r), ''''))
     from (select row_to_json(x)::text as r from (select %s from %s) x) y',
    c.oid::regclass::text, string_agg(quote_ident(a.attname), ', ' order by a.attnum), c.oid::regclass)
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema')
    and n.nspname not like 'pg\_toast%'
    and coalesce(pg_get_expr(d.adbin, d.adrelid), '') !~* '${VOLATILE_DEFAULT}'
  group by c.oid`;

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
  // the rows the migrations seeded (prices, limits, …), table by table
  const seeds: string[] = [];
  const queries = await c.query<[string]>(SEED_QUERIES, [], { rowMode: "array" });
  for (const [q] of queries.rows) {
    const { rows } = await c.query<unknown[]>(q, [], { rowMode: "array" });
    seeds.push(text(rows[0]));
  }
  out["seedRows"] = seeds.sort();
  return out;
}

type Setting = { name: string; setting: string | null; source: string };
async function settings(c: PGlite): Promise<Map<string, Setting>> {
  const { rows } = await c.query<Setting>("select name, setting, source from pg_settings");
  return new Map(rows.map((r) => [r.name, r]));
}

/**
 * One change of each kind in a clone, and the parts of the comparison that must then differ.
 * Every part of CATALOG, sequenceState and seedRows is named at least once (checked below).
 */
const CHANGES: readonly (readonly [readonly string[], string])[] = [
  [["functions"], "create or replace function public.clone_probe_fn() returns int language sql as 'select 1'"], // prettier-ignore
  [
    ["relations"],
    `DO $$ BEGIN IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.organizations'::regclass)
     THEN ALTER TABLE public.organizations NO FORCE ROW LEVEL SECURITY;
     ELSE ALTER TABLE public.organizations FORCE ROW LEVEL SECURITY; END IF; END $$`,
  ],
  [["policies"], "create policy clone_probe on public.organizations using (false)"],
  [["relations"], "grant select on public.organizations to public"],
  [["triggers"], "alter table public.raw_events disable trigger raw_events_append_only"],
  [["columns"], "alter table public.organizations add column clone_probe int"],
  [["indexes"], "create index clone_probe on public.organizations (id)"],
  [["constraints"], "alter table public.organizations add constraint clone_probe check (true)"],
  [
    ["roles", "relations"],
    "create role clone_probe; alter table public.organizations owner to clone_probe",
  ],
  [["functions"], "alter function public.app_org_visible(uuid) set work_mem = '1MB'"],
  [["functions"], "alter function public.app_org_visible(uuid) security invoker"],
  [
    ["roles", "functions"],
    "create role clone_probe_owner; alter function public.app_org_visible(uuid) owner to clone_probe_owner",
  ],
  [["sequenceState"], "select nextval('drizzle.__drizzle_migrations_id_seq')"],
  [["journal"], "delete from drizzle.__drizzle_migrations where id = (select max(id) from drizzle.__drizzle_migrations)"], // prettier-ignore
  [["namespaces"], "create schema clone_probe"],
  [["roles", "members"], "create role clone_probe_member; grant pg_monitor to clone_probe_member"],
  [["sequences"], "alter sequence drizzle.__drizzle_migrations_id_seq cache 7"],
  [["types"], "create domain public.clone_probe_domain as int"],
  [["enums"], "alter type public.org_kind add value 'clone_probe'"],
  [["defaultAcl"], "alter default privileges in schema public grant select on tables to public"],
  [["dbRoleSettings"], "alter role postgres set work_mem = '2MB'"],
  [
    ["dbRoleSettings"],
    "DO $$ BEGIN EXECUTE format('alter database %I set work_mem = ''2MB''', current_database()); END $$",
  ],
  [["seedRows"], "delete from public.jurisdictions where ctid = (select min(ctid) from public.jurisdictions)"], // prettier-ignore
];

/** A real migration takes seconds (more under coverage): a test that runs one gets its own budget. */
const MIGRATES = 120_000;

describe("freshPglite clones one migrated data dir", () => {
  // the reference, migrated for real once for the whole file; tests only read it
  let real: PGlite;
  let migrated: Record<string, string[]>;
  beforeAll(async () => {
    real = (await freshPglite({ fromClone: false })).client;
    migrated = await catalog(real);
    await (await freshPglite()).client.close(); // and this file's dump, migrated once
  }, 180_000);
  afterAll(async () => {
    await real.close();
  });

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

  it("a clone's catalog, seed rows and settings equal a freshly migrated PGlite's", async () => {
    const clone = await fresh();
    expect(await catalog(clone)).toEqual(migrated);
    // every part of the comparison is filled, and no ALTER DATABASE/ROLE … SET is in the dir
    for (const [name, rows] of Object.entries(migrated))
      if (name !== "dbRoleSettings" && name !== "defaultAcl") expect(rows.length, name).toBeGreaterThan(0); // prettier-ignore
    expect(migrated["dbRoleSettings"]).toEqual([]);
    expect(migrated["journal"]?.length).toBeGreaterThan(100);
    // seed rows are compared, and some table has rows (with a now() column left out: price_tiers)
    expect(migrated["seedRows"]?.some((r) => !r.includes(",0,"))).toBe(true);

    // session settings: the same names and values; a source differs only where PGlite itself
    // differs (it sets client_min_messages on the command line only when it runs initdb, which
    // the helper replays with SET, and reads client_encoding from its environment on a resume)
    const [want, got] = [await settings(real), await settings(clone)];
    expect([...got.keys()].sort()).toEqual([...want.keys()].sort());
    const sources: Record<string, [string, string]> = {};
    for (const [name, w] of want) {
      const g = got.get(name);
      expect(g?.setting, name).toBe(w.setting);
      if (g !== undefined && g.source !== w.source) sources[name] = [w.source, g.source];
    }
    expect(sources).toEqual({
      client_encoding: ["default", "environment variable"],
      client_min_messages: ["command line", "session"],
    });
  });

  it("raise notice and raise debug reach onNotice the same on a clone and a real instance", async () => {
    const notices = async (c: PGlite): Promise<string[]> => {
      const seen: string[] = [];
      await c.query(
        "DO $$ BEGIN RAISE NOTICE 'probe notice'; RAISE DEBUG 'probe debug'; END $$",
        [],
        { onNotice: (n) => seen.push(`${n.severity}: ${n.message}`) },
      );
      return seen;
    };
    const want = await notices(real);
    expect(want).toContain("NOTICE: probe notice");
    expect(want).toContain("DEBUG: probe debug");
    expect(await notices(await fresh())).toEqual(want);
  });

  it("every part of the comparison has a change that it must see", () => {
    const named = new Set(CHANGES.flatMap(([parts]) => parts));
    expect([...named].sort()).toEqual(Object.keys(migrated).sort());
  });

  it.each(CHANGES.map(([parts, sql]) => [parts.join(", "), parts, sql] as const))(
    "the comparison sees change %# in %s",
    async (_name, parts, sql) => {
      const c = await fresh();
      await c.exec(sql);
      const after = await catalog(c);
      for (const part of parts) expect(after[part], part).not.toEqual(migrated[part]);
    },
  );

  it(
    "fromClone: false and LEVYRAIL_TEST_MIGRATE_EACH=1 migrate for real; a clone does not",
    async () => {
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
    },
    MIGRATES,
  );

  it("the dump key changes with any migration file and with the helper itself", () => {
    const files = [
      { path: "0000_a.sql", bytes: Buffer.from("create table a ();") },
      { path: "meta/_journal.json", bytes: Buffer.from("{}") },
    ];
    const helper = Buffer.from("helper");
    const key = dumpKeyOf(files, helper);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(dumpKeyOf([...files].reverse(), helper)).toBe(key);
    const [a, b] = files as [(typeof files)[0], (typeof files)[0]];
    for (const changed of [
      dumpKeyOf([{ ...a, bytes: Buffer.from("create table b ();") }, b], helper), // a migration's bytes
      dumpKeyOf([{ ...a, path: "0001_a.sql" }, b], helper), // its name
      dumpKeyOf([b], helper), // a file removed
      dumpKeyOf([...files, { path: "0002_c.sql", bytes: Buffer.from("") }], helper), // added
      dumpKeyOf([{ path: "0000_a.sql", bytes: Buffer.from("") }, { path: "x", bytes: a.bytes }, b], helper), // prettier-ignore
      dumpKeyOf(files, Buffer.from("helper changed")), // the helper
    ])
      expect(changed).not.toBe(key);

    // the real key is that of drizzle/** and of pglite.ts, computed once per module instance
    const real = migrationFiles();
    expect(real.some((f) => f.path.endsWith(".sql"))).toBe(true);
    expect(real.some((f) => f.path.startsWith("meta/"))).toBe(true);
    const self = readFileSync(fileURLToPath(new URL("./pglite.ts", import.meta.url)));
    expect(migratedDumpKey()).toBe(dumpKeyOf(real, self));
    expect(migratedDumpKey()).toBe(migratedDumpKey());
  });
});
