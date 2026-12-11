import { randomBytes } from "node:crypto";
import { beginIdempotent, withOrg } from "@levyrail/db";
import { expect, it } from "vitest";
import { createPool, loadApiConfig } from "../../apps/api/src/main.js";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { runMigrations } from "../../apps/migrate/src/main.js";
import { APPEND_ONLY_REVIEWED } from "../../infra/checks/rls-smoke.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld, report, succeeded, withToken } from "../critical/delegated.js";
import { describePg } from "./fixture.js";

const connectClient = (pool: ReturnType<typeof createPool>) => pool.connect();
type RuntimeClient = Awaited<ReturnType<typeof connectClient>>;
interface Table {
  name: string;
  tenant: string;
  rls: boolean;
  update_column: string | null;
  insert_checks: string[];
}

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const tableOf = (name: string) => `public.${ident(name)}`;

async function attempt(client: RuntimeClient, statement: string, values: readonly string[]) {
  await client.query("savepoint tenant_probe");
  try {
    const { rowCount } = await client.query(statement, [...values]);
    return { rows: rowCount };
  } catch (error) {
    const { code, routine } = error as { code?: string; routine?: string };
    return { code, routine };
  } finally {
    await client.query("rollback to savepoint tenant_probe");
    await client.query("release savepoint tenant_probe");
  }
}

async function probeTables(client: RuntimeClient): Promise<Table[]> {
  const { rows } = await client.query<Table>(`
    select c.relname::text as name, tenant.attname::text as tenant, c.relrowsecurity as rls,
           (select a.attname::text from pg_attribute a
             where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
               and a.attgenerated = '' and a.attidentity = ''
               and has_column_privilege(c.oid, a.attnum, 'UPDATE')
               and has_column_privilege(c.oid, a.attnum, 'SELECT')
             order by (a.attnum = tenant.attnum), a.attnum limit 1) as update_column,
           array(select coalesce(pg_get_expr(p.polwithcheck, p.polrelid),
                                 pg_get_expr(p.polqual, p.polrelid), 'true')
                   from pg_policy p where p.polrelid = c.oid
                    and p.polpermissive and p.polcmd in ('a', '*')
                    and exists (select 1 from unnest(p.polroles) role_oid
                                where case when role_oid = 0 then true
                                           else pg_has_role(role_oid, 'USAGE') end)) as insert_checks
      from pg_class c join pg_attribute tenant on tenant.attrelid = c.oid
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
       and tenant.attname in ('org_id', 'tenant_id') and not tenant.attisdropped
     order by c.relname, tenant.attname
  `);
  return rows;
}

// An INSERT with no other fields can hit a BEFORE trigger before WITH CHECK runs. A
// foreign-key or check error is never enough on its own: verify the available RLS predicates.
async function insertPoliciesRejectForeign(client: RuntimeClient, t: Table, foreign: string) {
  const checks = t.insert_checks.map((check) => check.replaceAll(/\s+/g, ""));
  const orgCheck = `(${t.tenant}=app_current_org_id())`;
  const visibilityCheck = `app_org_visible(${t.tenant})`;
  if (!checks.every((check) => check === orgCheck || check === visibilityCheck)) return false;
  if (checks.length === 0) return true; // No permissive policy to allow the INSERT.
  const { rows } = await client.query<{ own: boolean | null; visible: boolean | null }>(
    "select app_current_org_id() = $1::uuid as own, app_org_visible($1::uuid) as visible",
    [foreign],
  );
  return rows[0]?.own === false && rows[0].visible === false;
}

async function appendOnlyTables(client: RuntimeClient) {
  const { rows } = await client.query<{ name: string; column: string; has_tenant: boolean }>(
    `select c.relname::text as name, col.attname::text as column,
            col.attname in ('org_id', 'tenant_id') as has_tenant
       from pg_class c cross join lateral (
         select a.attname from pg_attribute a
          where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
            and a.attgenerated = '' and a.attidentity = ''
          order by (a.attname not in ('org_id', 'tenant_id')), a.attnum limit 1
       ) col
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
        and (c.relname = any($1::text[]) or exists (
          select 1 from pg_trigger t join pg_proc p on p.oid = t.tgfoid
           where t.tgrelid = c.oid and p.proname = 'reject_append_only_change'
             and t.tgtype & 27 = 27 and t.tgqual is null and t.tgattr::text = ''
        ))
      order by c.relname`,
    [[...APPEND_ONLY_REVIEWED]],
  );
  return rows;
}

describePg("runtime tenant write boundaries", () => {
  const fixture = useApiFixture();

  it("denies cross-tenant DML, moving an owned row and changes to append-only tables", async () => {
    const f = fixture();
    await delegatedWorld(f);
    for (const side of ["A", "B"] as const) {
      const action = await withToken(f, side, "rls-write");
      expect((await report(f, side, action.id, succeeded(action.token), "report")).status).toBe(
        201,
      );
      // The buffer has genuine UPDATE grants, so this fixture reaches WITH CHECK.
      // Distinct keys leave the foreign tenant's primary key free during the move probe.
      const { org } = f[side];
      const claimed = await withOrg(f.pg.app, org, (tx) =>
        beginIdempotent(tx, org, `rls-${side}`, "POST", "/v1/actions", "a".repeat(64), new Date()),
      );
      expect(claimed).toEqual({ outcome: "new" });
    }

    const { rows } = await f.pg.adminPool.query<{ name: string }>(
      "select current_database() as name",
    );
    const db = rows[0]?.name;
    if (!db?.startsWith("levyrail_test_")) throw new Error("expected an isolated fixture database");
    const url = new URL(process.env.DATABASE_URL ?? "");
    url.pathname = `/${db}`;
    const serial = randomBytes(6).toString("hex");
    const runtime = {
      login: `rls_runtime_${serial}`,
      group: "levyrail_app",
      password: randomBytes(24).toString("hex"),
    };
    const auth = {
      login: `rls_auth_${serial}`,
      group: "levyrail_auth",
      password: randomBytes(24).toString("hex"),
    };
    const worker = {
      login: `rls_worker_${serial}`,
      group: "levyrail_worker",
      password: randomBytes(24).toString("hex"),
    };
    const unexpected: { context: string; observed: Awaited<ReturnType<typeof attempt>> }[] = [];
    const coverage: {
      service: string;
      tables: number;
      seededTables: number;
      appendOnly: number;
      insertPolicyChecks: number;
      updateWithCheckRefusals: number;
    }[] = [];
    try {
      await runMigrations(
        loadMigrateConfig({
          LEVYRAIL_ENV: "production",
          MIGRATION_DATABASE_URL: url.toString(),
          LEVYRAIL_RUNTIME_ROLE: runtime.login,
          LEVYRAIL_RUNTIME_ROLE_PASSWORD: runtime.password,
          LEVYRAIL_AUTH_RUNTIME_ROLE: auth.login,
          LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: auth.password,
          LEVYRAIL_WORKER_RUNTIME_ROLE: worker.login,
          LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: worker.password,
        }),
      );

      for (const [service, role] of [
        ["api", runtime],
        ["worker", runtime],
        // Since 0107 the worker has its own login in levyrail_worker (a member of levyrail_app):
        // it must meet the same cross-tenant write boundaries as the API login.
        ["worker_login", worker],
        ["auth_runtime", auth],
      ] as const) {
        const dsn = new URL(url);
        dsn.username = role.login;
        dsn.password = role.password;
        const pool = createPool(
          loadApiConfig({
            LEVYRAIL_ENV: "production",
            DATABASE_URL: dsn.toString(),
            LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 13).toString("base64"),
          }),
        );
        try {
          const client = await connectClient(pool);
          try {
            const identity = await client.query<{
              login: string;
              active: string;
              superuser: boolean;
              bypass: boolean;
            }>(
              `select session_user as login, current_user as active, rolsuper as superuser,
                      rolbypassrls as bypass from pg_roles where rolname = current_user`,
            );
            expect(identity.rows).toEqual([
              { login: role.login, active: role.group, superuser: false, bypass: false },
            ]);
            const tables = await probeTables(client);
            expect(tables.some(({ name }) => name === "actions")).toBe(true);
            expect(tables.filter(({ rls }) => !rls)).toEqual([]);
            let seededTables = 0;
            for (const { name, tenant } of tables) {
              const { rows } = await f.pg.adminPool.query<{ tenants: number }>(
                `select count(distinct ${ident(tenant)})::int as tenants from ${tableOf(name)}
                  where ${ident(tenant)} in ($1, $2)`,
                [f.A.org, f.B.org],
              );
              if (rows[0]?.tenants === 2) seededTables++;
            }
            expect(seededTables).toBeGreaterThan(0);
            const appendOnly = await appendOnlyTables(client);
            expect(appendOnly.map(({ name }) => name)).toEqual(
              expect.arrayContaining([...APPEND_ONLY_REVIEWED]),
            );
            let insertPolicyChecks = 0;
            let updateWithCheckRefusals = 0;

            for (const [own, foreign] of [
              [f.A.org, f.B.org],
              [f.B.org, f.A.org],
            ] as const) {
              await client.query("begin");
              try {
                await client.query("select set_config('app.org_id', $1, true)", [own]);
                for (const t of tables) {
                  const ref = tableOf(t.name);
                  const tenant = ident(t.tenant);
                  const column = ident(t.update_column ?? t.tenant);
                  const cases = [
                    ["foreign INSERT", `insert into ${ref} (${tenant}) values ($1)`, [foreign]],
                    [
                      "foreign UPDATE",
                      `update ${ref} set ${column} = ${column} where ${tenant} = $1`,
                      [foreign],
                    ],
                    ["foreign DELETE", `delete from ${ref} where ${tenant} = $1`, [foreign]],
                    [
                      "move owned row",
                      `update ${ref} set ${tenant} = $1 where ${tenant} = $2`,
                      [foreign, own],
                    ],
                  ] as const;
                  for (const [operation, sql, args] of cases) {
                    const observed = await attempt(client, sql, args);
                    if (
                      operation === "move owned row" &&
                      observed.routine === "ExecWithCheckOptions"
                    )
                      updateWithCheckRefusals++;
                    if (observed.code === "42501" || observed.rows === 0) continue;
                    if (
                      operation === "foreign INSERT" &&
                      (observed.code === "23503" || observed.code === "23514") &&
                      (await insertPoliciesRejectForeign(client, t, foreign))
                    ) {
                      insertPolicyChecks++;
                      continue;
                    }
                    unexpected.push({ context: `${service} ${t.name} ${operation}`, observed });
                  }
                }

                for (const { name, column, has_tenant: hasTenant } of appendOnly) {
                  const {
                    rows: [acl],
                  } = await client.query<{ denied: boolean }>(
                    `select not (has_any_column_privilege($1, 'UPDATE') or
                                 has_table_privilege($1, 'DELETE, TRUNCATE')) as denied`,
                    [tableOf(name)],
                  );
                  expect(acl?.denied, `${service} ${name} append-only`).toBe(true);
                  const ref = tableOf(name);
                  const col = ident(column);
                  const where = hasTenant ? `where ${col} = $1` : "";
                  const values = hasTenant ? [own] : [];
                  for (const statement of [
                    `update ${ref} set ${col} = default ${where}`,
                    `delete from ${ref} ${where}`,
                  ]) {
                    const observed = await attempt(client, statement, values);
                    if (observed.code !== "42501")
                      unexpected.push({ context: `${service} ${name} append-only`, observed });
                  }
                }
              } finally {
                await client.query("rollback");
              }
            }
            coverage.push({
              service,
              tables: tables.length,
              seededTables,
              appendOnly: appendOnly.length,
              insertPolicyChecks,
              updateWithCheckRefusals,
            });
            if (role.group === "levyrail_app" || role.group === "levyrail_worker")
              expect(updateWithCheckRefusals).toBeGreaterThanOrEqual(2);
          } finally {
            client.release();
          }
        } finally {
          await pool.end();
        }
      }
      expect(unexpected).toEqual([]);
      console.info("RLS write coverage, both tenant directions", coverage);
    } finally {
      for (const role of [runtime, auth, worker])
        await f.pg.adminPool.query(`drop role if exists ${ident(role.login)}`);
    }
  }, 120_000);
});
