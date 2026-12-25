/**
 * freshPostgres() copies one migrated template database instead of migrating each database.
 * The copy must be the same database a migration makes: same catalog, same grants, same seed
 * rows, same migrations journal. Anything a copy would not carry (database-level grants, owner or
 * settings) shows up here as a difference, and the dump is shown to see each kind of change. The
 * template itself accepts no connections and holds no settings; its name follows the migrations
 * and this helper's code; its build lock and leftover cleanup are safe across runs on one server.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Db, MIGRATIONS_FOLDER } from "../src/index.js";
import {
  type FreshPostgres,
  HELPER_FILE,
  LEFTOVER_BUILD_AFTER_MS,
  MAINTENANCE_DATABASE,
  TEMPLATE_LOCK,
  describePg,
  dropLeftoverBuilds,
  ensureTemplate,
  freshPostgres,
  migrationsHash,
  queryRows,
  templateName,
} from "./pg.js";

const url = process.env.DATABASE_URL ?? "";

const USER_SCHEMA = `n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
  and n.nspname not like 'pg_temp%' and n.nspname not like 'pg_toast_temp%'`;

/** Every query returns one text column `r`; the dump is each query's sorted rows. */
const CATALOG: Record<string, string> = {
  database: `select concat_ws('|', datdba::regrole::text, datacl::text,
      pg_encoding_to_char(encoding), datcollate, datctype, datconnlimit) as r
    from pg_database d where datname = current_database()`,
  /** Every ALTER DATABASE … SET and ALTER ROLE … IN DATABASE … SET of this database. */
  database_settings: `select concat_ws('|', coalesce(nullif(s.setrole, 0)::regrole::text, 'ALL'),
      s.setconfig::text) as r
    from pg_db_role_setting s join pg_database d on d.oid = s.setdatabase
    where d.datname = current_database()`,
  schemas: `select concat_ws('|', nspname, nspowner::regrole::text, nspacl::text) as r
    from pg_namespace n where ${USER_SCHEMA}`,
  extensions: `select concat_ws('|', extname, extversion, n.nspname) as r
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace`,
  relations: `select concat_ws('|', n.nspname, c.relname, c.relkind, c.relowner::regrole::text,
      c.relrowsecurity, c.relforcerowsecurity, c.relpersistence, c.relacl::text,
      c.reloptions::text) as r
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where ${USER_SCHEMA}`,
  columns: `select concat_ws('|', n.nspname, c.relname, a.attnum, a.attname,
      format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated,
      a.attisdropped, pg_get_expr(ad.adbin, ad.adrelid), a.attacl::text, co.collname) as r
    from pg_attribute a join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_attrdef ad on ad.adrelid = a.attrelid and ad.adnum = a.attnum
    left join pg_collation co on co.oid = a.attcollation and a.attcollation <> 0
    where a.attnum > 0 and ${USER_SCHEMA}`,
  constraints: `select concat_ws('|', n.nspname, c.conrelid::regclass::text,
      c.contypid::regtype::text, c.conname, pg_get_constraintdef(c.oid), c.condeferrable,
      c.condeferred, c.convalidated) as r
    from pg_constraint c join pg_namespace n on n.oid = c.connamespace where ${USER_SCHEMA}`,
  indexes: `select concat_ws('|', schemaname, tablename, indexname, indexdef) as r
    from pg_indexes where schemaname not in ('pg_catalog', 'information_schema')`,
  views: `select concat_ws('|', schemaname, viewname, md5(definition)) as r
    from pg_views where schemaname not in ('pg_catalog', 'information_schema')`,
  functions: `select concat_ws('|', n.nspname, p.proname,
      pg_get_function_identity_arguments(p.oid), pg_get_function_result(p.oid), p.prokind,
      l.lanname, p.provolatile, p.prosecdef, p.proleakproof, p.proconfig::text,
      p.proowner::regrole::text, p.proacl::text, md5(p.prosrc)) as r
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    join pg_language l on l.oid = p.prolang where ${USER_SCHEMA}`,
  types: `select concat_ws('|', n.nspname, t.typname, t.typtype, t.typowner::regrole::text,
      t.typacl::text,
      (select string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e
       where e.enumtypid = t.oid)) as r
    from pg_type t join pg_namespace n on n.oid = t.typnamespace
    where ${USER_SCHEMA} and t.typtype in ('e', 'd', 'c', 'r', 'm')
      and not exists (select 1 from pg_class c where c.reltype = t.oid and c.relkind <> 'c')`,
  policies: `select concat_ws('|', schemaname, tablename, policyname, permissive,
      roles::text, cmd, qual, with_check) as r from pg_policies`,
  triggers: `select concat_ws('|', t.tgrelid::regclass::text, t.tgname, t.tgenabled,
      pg_get_triggerdef(t.oid)) as r from pg_trigger t where not t.tgisinternal`,
  event_triggers: `select concat_ws('|', evtname, evtevent, evtenabled, evtfoid::regproc::text)
    as r from pg_event_trigger`,
  rules: `select concat_ws('|', schemaname, tablename, rulename, md5(definition)) as r
    from pg_rules where schemaname not in ('pg_catalog', 'information_schema')`,
  sequences: `select concat_ws('|', schemaname, sequencename, sequenceowner, data_type,
      start_value, min_value, max_value, increment_by, cycle, cache_size, last_value) as r
    from pg_sequences`,
  default_acl: `select concat_ws('|', d.defaclrole::regrole::text, n.nspname, d.defaclobjtype,
      d.defaclacl::text) as r
    from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace`,
  publications: `select pubname as r from pg_publication`,
};

/**
 * Default expressions whose value depends on when the migration ran (`now()`) or is random: those
 * columns differ between any two migrations, so they are left out of the row comparison.
 */
const VOLATILE_DEFAULT = String.raw`now\(\)|CURRENT_|clock_timestamp|statement_timestamp|transaction_timestamp|random|uuid|txid|xact`;

/** Each table's row count and the md5 of its rows: seed data and the migrations journal. */
async function tableContents(db: Db): Promise<string[]> {
  const tables = await queryRows<{ t: string; cols: string | null }>(
    db,
    sql.raw(`select format('%I.%I', n.nspname, c.relname) as t,
        (select string_agg(format('%I', a.attname), ', ' order by a.attnum)
         from pg_attribute a left join pg_attrdef ad
           on ad.adrelid = a.attrelid and ad.adnum = a.attnum
         where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
           and coalesce(pg_get_expr(ad.adbin, ad.adrelid), '') !~ '${VOLATILE_DEFAULT}') as cols
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p') and ${USER_SCHEMA} order by 1`),
  );
  const out: string[] = [];
  for (const { t, cols } of tables) {
    const [row] = await queryRows<{ n: string; h: string | null }>(
      db,
      sql.raw(`select count(*)::text as n,
        md5(string_agg(x::text, E'\\n' order by x::text collate "C")) as h
        from (select ${cols ?? "1"} from ${t}) x`),
    );
    out.push(`${t}|${cols ?? ""}|${row?.n ?? ""}|${row?.h ?? ""}`);
  }
  return out;
}

async function dump(db: Db, withContents = true): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const [part, query] of Object.entries(CATALOG)) {
    const rows = await queryRows<{ r: string | null }>(db, sql.raw(query));
    out[part] = rows.map((x) => x.r ?? "").sort();
  }
  if (withContents) out.contents = await tableContents(db);
  return out;
}

async function withMaintenance<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: maintenanceUrl() });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

describePg("freshPostgres template copy", () => {
  let copied: FreshPostgres;
  let migrated: FreshPostgres;

  beforeAll(async () => {
    copied = await freshPostgres();
    migrated = await freshPostgres({ fromTemplate: false });
  });

  afterAll(async () => {
    await copied.close();
    await migrated.close();
  });

  it("is the same database a full migration makes", async () => {
    const [a, b] = await Promise.all([dump(copied.admin), dump(migrated.admin)]);
    expect(a.relations?.length).toBeGreaterThan(100);
    expect(a.functions?.length).toBeGreaterThan(10);
    expect(a.policies?.length).toBeGreaterThan(10);
    for (const part of Object.keys(b))
      expect({ part, rows: a[part] }).toEqual({ part, rows: b[part] });
  });

  it("notices each kind of difference a copy could lose", async () => {
    const other = await freshPostgres();
    try {
      const [row] = await queryRows<{ d: string }>(
        other.admin,
        sql`select current_database() as d`,
      );
      const db = row?.d ?? "";
      /** Each change, and the part of the dump that must see it. */
      const changes: [string, string][] = [
        ["revoke all on table jurisdictions from levyrail_app", "relations"],
        ["grant select (code) on table jurisdictions to levyrail_worker", "columns"],
        ["alter table actions force row level security", "relations"],
        ["alter table actions no force row level security", "relations"],
        ["alter table actions disable row level security", "relations"],
        ["alter table jurisdictions owner to levyrail_app", "relations"],
        ["alter function levyrail_schema_version() set search_path = public", "functions"],
        ["alter function levyrail_schema_version() security invoker", "functions"],
        ["alter function levyrail_schema_version() owner to levyrail_app", "functions"],
        ["alter type agent_source owner to levyrail_app", "types"],
        ["alter schema drizzle owner to levyrail_app", "schemas"],
        ["alter default privileges grant select on tables to levyrail_worker", "default_acl"],
        [
          "alter default privileges in schema public grant usage on types to levyrail_app",
          "default_acl",
        ],
        [`drop policy if exists "${await firstPolicy(other.admin)}" on actions`, "policies"],
        [`alter database ${db} owner to levyrail_app`, "database"],
        [`grant temporary on database ${db} to levyrail_worker`, "database"],
        [`alter database ${db} set work_mem = '8MB'`, "database_settings"],
        [`alter role levyrail_app in database ${db} set work_mem = '4MB'`, "database_settings"],
      ];
      let before = await dump(other.admin, false);
      for (const [change, part] of changes) {
        await other.admin.execute(sql.raw(change));
        const after = await dump(other.admin, false);
        expect(after[part], change).not.toEqual(before[part]);
        before = after;
      }
    } finally {
      await other.close();
    }
  });

  it("copies a template nobody connects to and that holds no database settings", async () => {
    const name = await ensureTemplate(); // also under LEVYRAIL_TEST_MIGRATE_EACH=1
    expect(name).toBe(templateName());
    const state = await withMaintenance(async (c) => {
      const db = await c.query<{ t: boolean; conn: boolean }>(
        "select datistemplate as t, datallowconn as conn from pg_database where datname = $1",
        [name],
      );
      // Settings of every kind: ALTER DATABASE … SET (setrole 0) and ALTER ROLE … IN DATABASE … SET.
      const settings = await c.query(
        `select s.setrole, s.setconfig from pg_db_role_setting s
         join pg_database d on d.oid = s.setdatabase where d.datname = $1`,
        [name],
      );
      const sessions = await c.query("select pid from pg_stat_activity where datname = $1", [name]);
      return { db: db.rows, settings: settings.rows, sessions: sessions.rowCount };
    });
    expect(state).toEqual({ db: [{ t: true, conn: false }], settings: [], sessions: 0 });
  });

  it("gives every caller its own database", async () => {
    const other = await freshPostgres();
    try {
      const names = await Promise.all(
        [copied, other].map(async (p) => {
          const [row] = await queryRows<{ d: string }>(
            p.admin,
            sql`select current_database() as d`,
          );
          return row?.d;
        }),
      );
      expect(names[0]).not.toBe(names[1]);
    } finally {
      await other.close();
    }
  });
});

describePg("ensureTemplate", () => {
  it("takes its lock in the maintenance database, whatever database DATABASE_URL names", async () => {
    const other = await freshPostgres();
    const holder = new pg.Client({ connectionString: maintenanceUrl() });
    await holder.connect();
    try {
      const [row] = await queryRows<{ d: string }>(
        other.admin,
        sql`select current_database() as d`,
      );
      const otherUrl = new URL(url);
      otherUrl.pathname = `/${row?.d ?? ""}`;
      await holder.query("select pg_advisory_lock($1)", [TEMPLATE_LOCK]);
      let settled = false;
      const run = ensureTemplate(otherUrl.toString()).finally(() => {
        settled = true;
      });
      let waiting = 0;
      for (let i = 0; i < 100 && waiting === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const w = await holder.query(
          `select 1 from pg_locks l join pg_database d on d.oid = l.database
           where l.locktype = 'advisory' and not l.granted and d.datname = $1
             and l.objid = ($2::bigint & 4294967295)::oid`,
          [MAINTENANCE_DATABASE, TEMPLATE_LOCK],
        );
        waiting = w.rowCount ?? 0;
      }
      expect({ waiting: waiting > 0, settled }).toEqual({ waiting: true, settled: false });
      await holder.query("select pg_advisory_unlock($1)", [TEMPLATE_LOCK]);
      await expect(run).resolves.toBe(templateName());
    } finally {
      await holder.query("select pg_advisory_unlock_all()").catch(() => undefined);
      await holder.end();
      await other.close();
    }
  });

  it("drops only a build database that is old and that nobody is connected to", async () => {
    const now = Date.now();
    const build = (startedAt: number): string =>
      `levyrail_tmplbuild_${String(startedAt)}_${randomBytes(6).toString("hex")}`;
    const old = build(now - LEFTOVER_BUILD_AFTER_MS - 60_000);
    const busy = build(now - LEFTOVER_BUILD_AFTER_MS - 60_000);
    const recent = build(now - 60_000);
    const names = [old, busy, recent];
    await withMaintenance(async (c) => {
      for (const n of names) await c.query(`create database ${n}`);
      const u = new URL(url);
      u.pathname = `/${busy}`;
      const session = new pg.Client({ connectionString: u.toString() });
      await session.connect();
      try {
        const dropped = await dropLeftoverBuilds(c, now);
        const left = await c.query<{ datname: string }>(
          "select datname from pg_database where datname = any($1::text[]) order by datname",
          [names],
        );
        expect({
          dropped: dropped.filter((d) => names.includes(d)),
          left: left.rows.map((r) => r.datname),
        }).toEqual({ dropped: [old], left: [busy, recent].sort() });
      } finally {
        await session.end();
        for (const n of names) await c.query(`drop database if exists ${n} with (force)`);
      }
    });
  });

  it("does not rewrite the template's last-use stamp while it is fresh", async () => {
    const stamp = (): Promise<string | undefined> =>
      withMaintenance(async (c) => {
        const r = await c.query<{ used: string }>(
          "select shobj_description(oid, 'pg_database') as used from pg_database where datname = $1",
          [templateName()],
        );
        return r.rows[0]?.used;
      });
    await ensureTemplate();
    const first = await stamp();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ensureTemplate();
    expect(first).toMatch(/^\d{13}$/);
    expect(await stamp()).toBe(first);
  });
});

function maintenanceUrl(): string {
  const u = new URL(url);
  u.pathname = `/${MAINTENANCE_DATABASE}`;
  return u.toString();
}

async function firstPolicy(db: Db): Promise<string> {
  const [row] = await queryRows<{ p: string }>(
    db,
    sql`select policyname as p from pg_policies where tablename = 'actions' order by 1 limit 1`,
  );
  if (row === undefined) throw new Error("actions has no policy");
  return row.p;
}

describe("templateName", () => {
  it("changes when the helper that builds the template changes", () => {
    const source = readFileSync(HELPER_FILE);
    expect(templateName()).toBe(templateName(MIGRATIONS_FOLDER, source));
    expect(templateName(MIGRATIONS_FOLDER, Buffer.concat([source, Buffer.from("\n")]))).not.toBe(
      templateName(),
    );
  });

  it("changes when any migration file changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "levyrail-migrations-"));
    try {
      cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
      expect(templateName(dir)).toBe(templateName());
      writeFileSync(join(dir, "meta", "_journal.json"), "{}");
      expect(templateName(dir)).not.toBe(templateName());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("migrationsHash", () => {
  it("changes when any migration file changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "levyrail-migrations-"));
    try {
      cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
      const before = migrationsHash(dir);
      expect(before).toBe(migrationsHash(MIGRATIONS_FOLDER));
      writeFileSync(join(dir, "meta", "_journal.json"), "{}");
      expect(migrationsHash(dir)).not.toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
