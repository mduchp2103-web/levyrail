// ADR-003 check 2 (deploy spec §8): "RLS with two tenants; append-only tables refuse UPDATE and
// DELETE", as a script that runs against the DEPLOYED database as the runtime role:
//
//   DATABASE_URL=<runtime url> tsx infra/checks/rls-smoke.ts
//
// It reads the two demo tenants the seed created (ids derive from the manifest keys) and checks,
// from the runtime role's own session: it is the tenant role and not a privileged one; each tenant
// context sees exactly its own organisations and, in every row-level-security table, only rows of
// those organisations; no context sees nothing; a write into another tenant is refused; no table
// the role can touch has an `org_id` and no row-level security; and the append-only tables still
// have their row and truncate triggers enabled and give the role no UPDATE/DELETE/TRUNCATE.
// Every statement runs in a transaction that is rolled back. A finding names a check or a table,
// never a row or a value. The behaviour of every append-only table on a row is covered by
// `tests/critical` on the same migrations; this proves the deployed catalog matches.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { type Manifest, isMain, parseManifest, uuidV5 } from "../seed/seed.js";

export interface Finding {
  readonly ok: boolean;
  readonly check: string;
  readonly detail: string;
}

/** Tables that have been append-only since migrations 0002 and 0003; more may be (and are found). */
const APPEND_ONLY_REVIEWED = [
  "raw_events",
  "observations",
  "evidence",
  "tax_determinations",
  "ledger_entries",
  "tax_registrations",
  "party_tax_ids",
] as const;

const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;

/** Runs `f` in a read-only transaction scoped to `orgId` (none: no context), always rolled back. */
async function inContext<T>(
  c: pg.ClientBase,
  orgId: string | null,
  f: () => Promise<T>,
): Promise<T> {
  await c.query("begin read only");
  try {
    if (orgId !== null) await c.query("select set_config('app.org_id', $1, true)", [orgId]);
    return await f();
  } finally {
    await c.query("rollback");
  }
}

interface RlsTable {
  readonly name: string;
  readonly column: string;
}

export async function rlsSmoke(c: pg.ClientBase, manifest: Manifest): Promise<Finding[]> {
  const out: Finding[] = [];
  const add = (ok: boolean, check: string, detail: string) => out.push({ ok, check, detail });

  // 1. the session is the tenant role: not a superuser, no BYPASSRLS, not the table owner.
  const who = await c.query<{ u: string; s: boolean; b: boolean; owns: string }>(
    `select current_user::text as u, r.rolsuper as s, r.rolbypassrls as b,
            (select count(*) from pg_class where relowner = r.oid and relnamespace = 'public'::regnamespace)::text as owns
       from pg_roles r where r.rolname = current_user`,
  );
  const w = who.rows[0];
  const sessionOk = w?.u === "levyrail_app" && !w.s && !w.b && w.owns === "0";
  add(
    sessionOk,
    "session role",
    sessionOk
      ? "levyrail_app, no SUPERUSER or BYPASSRLS, owns no table"
      : "the session is not the plain tenant role levyrail_app (DATABASE_URL must be the runtime URL)",
  );

  // 2. tenant tables: every table of schema public with a tenant column that the role can read, with
  //    or without row-level security (a table that lost it must show up as a leak).
  const tables = await c.query<{ name: string; has_org: boolean; can_select: boolean }>(
    `select c.relname::text as name,
            exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id'
                      and not a.attisdropped) as has_org,
            has_table_privilege(c.oid, 'SELECT') as can_select
       from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
        order by 1`,
  );
  const rls: RlsTable[] = tables.rows
    .filter((t) => t.can_select && (t.has_org || t.name === "organizations"))
    .map((t) => ({ name: t.name, column: t.name === "organizations" ? "id" : "org_id" }));

  const unprotected = await c.query<{ name: string }>(
    `select c.relname::text as name from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and not c.relrowsecurity
        and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id'
                      and not a.attisdropped)
        and has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE') order by 1`,
  );
  for (const t of unprotected.rows)
    add(
      false,
      `table ${t.name}`,
      "has org_id and no row-level security, and the tenant role can use it",
    );

  // 3. visibility, tenant by tenant and with no context at all.
  const visible = async (orgId: string | null, expected: string[], label: string) => {
    const bad: string[] = [];
    await inContext(c, orgId, async () => {
      const orgs = await c.query<{ id: string }>(
        "select id::text as id from organizations order by 1",
      );
      const got = orgs.rows.map((r) => r.id);
      if (JSON.stringify(got) !== JSON.stringify([...expected].sort()))
        bad.push(
          expected.length > 0 && got.length === 0
            ? "organizations not found: was the seed run on this database?"
            : `organizations visible: ${String(got.length)}, expected ${String(expected.length)}`,
        );
      for (const t of rls) {
        const r = await c.query<{ n: string }>(
          `select count(*)::text as n from ${ident(t.name)} where not (${ident(t.column)} = any($1::uuid[]))`,
          [expected],
        );
        if (r.rows[0]?.n !== "0") bad.push(`${t.name} shows rows of another tenant`);
      }
    });
    add(
      bad.length === 0,
      label,
      bad.length === 0 ? "sees its own organisations and rows only" : bad.join("; "),
    );
  };
  const orgIds = manifest.tenants.map((t) => ({
    key: t.key,
    account: uuidV5(`${t.key}/account`),
    client: uuidV5(`${t.key}/client`),
  }));
  for (const t of orgIds) {
    await visible(t.account, [t.account, t.client], `visibility ${t.key} (account context)`);
    await visible(t.client, [t.client], `visibility ${t.key} (client context)`);
  }
  await visible(null, [], "no context");

  // 4. a write into another tenant is refused (row-level security WITH CHECK), then rolled back.
  const [first, second] = orgIds;
  if (first === undefined || second === undefined) {
    add(false, "cross-tenant write", "needs two tenants in the manifest");
  } else {
    await c.query("begin");
    try {
      await c.query("select set_config('app.org_id', $1, true)", [first.client]);
      await c.query("savepoint probe");
      try {
        await c.query(
          "insert into users (id, org_id, display_name) values (gen_random_uuid(), $1, 'rls-smoke')",
          [second.client],
        );
        add(
          false,
          "cross-tenant write",
          `a row for tenant ${second.key} was accepted from tenant ${first.key}`,
        );
      } catch (e) {
        const message = (e as { message?: unknown }).message;
        const rlsRefusal = typeof message === "string" && /row-level security/.test(message);
        add(
          true,
          "cross-tenant write",
          rlsRefusal
            ? "refused by row-level security"
            : "refused (by privilege: the role has no INSERT on users, so row-level security was not exercised)",
        );
      }
    } finally {
      await c.query("rollback");
    }
  }

  // 5. append-only tables: row trigger (UPDATE, DELETE) and truncate trigger enabled, no privilege.
  // A table is append-only when it has a row trigger of reject_append_only_change() for every UPDATE
  // and DELETE (no WHEN, no column list). Other tables use the same function for one column, or only
  // for DELETE and TRUNCATE (rows that move through states), and are not in this set.
  const appendOnly = await c.query<{
    tbl: string;
    rows_ok: boolean;
    truncate_ok: boolean;
    can_change: boolean;
  }>(
    `select c.relname::text as tbl,
            coalesce(bool_or(full_row and t.tgenabled in ('O', 'A')), false) as rows_ok,
            coalesce(bool_or(is_truncate and t.tgenabled in ('O', 'A')), false) as truncate_ok,
            has_table_privilege(c.oid, 'UPDATE, DELETE, TRUNCATE') as can_change
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_proc p on p.oid = t.tgfoid
       cross join lateral (select (t.tgtype & 1) = 1 and (t.tgtype & 2) = 2 and (t.tgtype & 8) = 8
                                  and (t.tgtype & 16) = 16 and t.tgqual is null
                                  and t.tgattr::text = '' as full_row,
                                  (t.tgtype & 1) = 0 and (t.tgtype & 2) = 2
                                  and (t.tgtype & 32) = 32 as is_truncate) k(full_row, is_truncate)
      where p.proname = 'reject_append_only_change' and not t.tgisinternal
      group by c.oid, c.relname
     having bool_or(full_row) order by 1`,
  );
  const known = new Map(appendOnly.rows.map((r) => [r.tbl, r]));
  for (const name of APPEND_ONLY_REVIEWED)
    if (!known.has(name)) add(false, `append-only ${name}`, "no append-only trigger is installed");
  for (const r of appendOnly.rows) {
    const problems = [
      ...(r.rows_ok ? [] : ["the UPDATE/DELETE trigger is missing or disabled"]),
      ...(r.truncate_ok ? [] : ["the TRUNCATE trigger is missing or disabled"]),
      ...(r.can_change ? ["the tenant role has UPDATE, DELETE or TRUNCATE on it"] : []),
    ];
    add(
      problems.length === 0,
      `append-only ${r.tbl}`,
      problems.length === 0 ? "triggers enabled, no change privilege" : problems.join("; "),
    );
  }
  return out;
}

export function format(findings: readonly Finding[]): { code: number; lines: string[] } {
  const lines = findings.map((f) => `${f.ok ? "ok  " : "FAIL"} ${f.check}: ${f.detail}`);
  const bad = findings.filter((f) => !f.ok).length;
  lines.push(
    `rls-smoke: ${String(findings.length - bad)} of ${String(findings.length)} checks passed`,
  );
  return { code: bad === 0 ? 0 : 1, lines };
}

export async function main(
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ code: number; lines: string[] }> {
  const url = env.DATABASE_URL;
  if (url === undefined || url === "")
    return { code: 2, lines: ["rls-smoke: DATABASE_URL (the runtime URL) is required"] };
  if (env.MIGRATION_DATABASE_URL !== undefined)
    return {
      code: 2,
      lines: [
        "rls-smoke: MIGRATION_DATABASE_URL is set: this check must run with the runtime role only",
      ],
    };
  const manifest = parseManifest(
    readFileSync(resolve(import.meta.dirname, "../seed/demo.json"), "utf8"),
  );
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return format(await rlsSmoke(client, manifest));
  } finally {
    await client.end();
  }
}

if (isMain(process.argv[1], import.meta.url)) {
  main(process.env)
    .then(({ code, lines }) => {
      for (const l of lines) console.log(l);
      process.exit(code);
    })
    .catch(() => {
      console.error("rls-smoke: stopped (details withheld)");
      process.exit(1);
    });
}
