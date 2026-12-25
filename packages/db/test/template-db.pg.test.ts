/**
 * freshPostgres() copies one migrated template database instead of migrating each database.
 * The copy must be the same database a migration makes: same catalog, same grants, same seed
 * rows, same migrations journal. Anything a copy would not carry (database-level grants or
 * settings) shows up here as a difference.
 */
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Db, MIGRATIONS_FOLDER } from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, migrationsHash, queryRows } from "./pg.js";

const USER_SCHEMA = `n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
  and n.nspname not like 'pg_temp%' and n.nspname not like 'pg_toast_temp%'`;

/** Every query returns one text column `r`; the dump is each query's sorted rows. */
const CATALOG: Record<string, string> = {
  database: `select concat_ws('|', datacl::text, pg_encoding_to_char(encoding), datcollate,
      datctype, datconnlimit, (select setconfig::text from pg_db_role_setting
      where setdatabase = d.oid and setrole = 0)) as r
    from pg_database d where datname = current_database()`,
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
  types: `select concat_ws('|', n.nspname, t.typname, t.typtype, t.typacl::text,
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

async function dump(db: Db): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const [part, query] of Object.entries(CATALOG)) {
    const rows = await queryRows<{ r: string | null }>(db, sql.raw(query));
    out[part] = rows.map((x) => x.r ?? "").sort();
  }
  out.contents = await tableContents(db);
  return out;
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

  it("notices a grant or a database setting that differs", async () => {
    const other = await freshPostgres();
    try {
      const before = await dump(other.admin);
      await other.admin.execute(sql`revoke all on table jurisdictions from levyrail_app`);
      const [db] = await queryRows<{ d: string }>(other.admin, sql`select current_database() as d`);
      await other.admin.execute(sql.raw(`alter database ${db?.d ?? ""} set work_mem = '8MB'`));
      const after = await dump(other.admin);
      expect(after.relations).not.toEqual(before.relations);
      expect(after.database).not.toEqual(before.database);
    } finally {
      await other.close();
    }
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
