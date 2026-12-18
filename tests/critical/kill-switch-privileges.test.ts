// C4 adversarial cases for the kill switch (migrations 0037, 0039; LEV-012 S3a/S3b; ADR-008 §2.5).
// The switch is only as strong as the rows and functions behind it: a runtime role that could
// write a lock row, run the internal pass, or turn the global switch would defeat it. These cases
// check every runtime role (levyrail_app, levyrail_auth) and PUBLIC, not one, and every kill
// switch function the database has. Real PostgreSQL 17, two tenants.
import { withOrg } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Tenant, tenant } from "../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

const ROLES = ["levyrail_app", "levyrail_auth", "public"] as const;
/** What a tenant may run (0037), by signature: its own switches, and whether one covers it. */
const APP_MAY_RUN = new Set([
  "kill_switch_covers(uuid,uuid)",
  "set_kill_switch(text,uuid,text,uuid,text)",
  "kill_switch_state(uuid)",
  "kill_switch_set_by(uuid)",
]);
/** Every kill switch function of 0037 and 0039. A new one makes this case fail until it is listed. */
const FUNCTIONS = [
  "apply_kill_switch",
  "kill_switch_covering",
  "kill_switch_covers",
  "kill_switch_note_ok",
  "kill_switch_pass",
  "kill_switch_pass_scope",
  "kill_switch_passed",
  "kill_switch_set_by",
  "kill_switch_state",
  "revoke_tokens_on_kill_switch",
  "set_global_kill_switch",
  "set_kill_switch",
  "stamp_kill_switch",
  "store_kill_switch_events",
];

describePg("kill switch: no runtime role reaches the locks, the pass or the global switch", () => {
  let pg: FreshPostgres;
  const ten = {} as Record<"A" | "B", Tenant>;

  beforeAll(async () => {
    pg = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pg.admin, k);
      ten[k] = await withOrg(pg.app, org, (tx) => tenant(tx, k, 4, org));
    }
  });
  afterAll(async () => {
    await pg.close();
  });

  const rows = async <T>(q: string, p: unknown[] = []) =>
    (await pg.adminPool.query<T & Record<string, unknown>>(q, p)).rows;

  it("no runtime role and not PUBLIC has any privilege on the gate and hold rows, not even on a column", async () => {
    const out: string[] = [];
    for (const table of ["public.kill_switch_gates", "public.kill_switch_locks"])
      for (const role of ROLES) {
        for (const priv of [
          "SELECT",
          "INSERT",
          "UPDATE",
          "DELETE",
          "TRUNCATE",
          "REFERENCES",
          "TRIGGER",
        ]) {
          const [r] = await rows<{ ok: boolean }>("select has_table_privilege($1, $2, $3) as ok", [
            role,
            table,
            priv,
          ]);
          if (r?.ok !== false) out.push(`${role} ${priv} ${table}`);
        }
        // A column grant is not seen by has_table_privilege (0037 uses them on kill_switches).
        for (const priv of ["SELECT", "INSERT", "UPDATE", "REFERENCES"]) {
          const [r] = await rows<{ ok: boolean }>(
            "select has_any_column_privilege($1, $2, $3) as ok",
            [role, table, priv],
          );
          if (r?.ok !== false) out.push(`${role} column ${priv} ${table}`);
        }
      }
    expect(out).toEqual([]);
  });

  it("every kill switch function: SECURITY DEFINER with pg_temp last; only the three of a tenant run, by levyrail_app", async () => {
    const fns = await rows<{
      sig: string;
      name: string;
      definer: boolean;
      config: string[] | null;
    }>(
      `select regexp_replace(p.oid::regprocedure::text, ' ', '', 'g') as sig, p.proname as name,
              p.prosecdef as definer, p.proconfig as config
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and position('kill_switch' in p.proname) > 0
        order by 1`,
    );
    expect([...new Set(fns.map((f) => f.name))].sort()).toEqual(FUNCTIONS);
    expect(
      fns
        .filter((f) => APP_MAY_RUN.has(f.sig))
        .map((f) => f.sig)
        .sort(),
    ).toEqual([...APP_MAY_RUN].sort());
    const out: string[] = [];
    for (const f of fns) {
      const path = (f.config ?? []).find((c) => c.startsWith("search_path="));
      if (f.definer && !/pg_temp$/.test(path ?? ""))
        out.push(`${f.sig}: search_path ${path ?? "unset"}`);
      for (const role of ROLES) {
        const [r] = await rows<{ ok: boolean }>(
          "select has_function_privilege($1, $2::regprocedure, 'EXECUTE') as ok",
          [role, f.sig],
        );
        const allowed = role === "levyrail_app" && APP_MAY_RUN.has(f.sig);
        if (r?.ok !== allowed) out.push(`${role} EXECUTE ${f.sig}: ${String(r?.ok)}`);
      }
    }
    expect(out).toEqual([]);
  });

  it("a tenant session cannot turn the global switch, run the pass for itself or another org, or touch a lock row", async () => {
    /** Runs `q` as `role` with org A, then rolls back; the error code and message, or "ok". */
    const as = async (role: string, q: string) => {
      const c = await pg.adminPool.connect();
      try {
        await c.query("begin");
        await c.query(`set local role ${role}`);
        await c.query("select set_config('app.org_id', $1, true)", [ten.A.org]);
        await c.query(q);
        return "ok";
      } catch (e) {
        const err = e as { code?: string; message?: string };
        return `${err.code ?? "error"} ${err.message ?? ""}`;
      } finally {
        await c.query("rollback").catch(() => undefined);
        c.release();
      }
    };
    // The harness works: what a tenant may do goes through.
    expect(await as("levyrail_app", `select kill_switch_covers('${ten.A.org}'::uuid, null)`)).toBe(
      "ok",
    );
    const out: Record<string, string> = {};
    for (const role of ["levyrail_app", "levyrail_auth"]) {
      out[`${role} global on`] = await as(role, "select set_global_kill_switch('on', 'x', 'test')");
      out[`${role} pass A`] = await as(role, `select kill_switch_pass('${ten.A.org}'::uuid)`);
      out[`${role} pass B`] = await as(role, `select kill_switch_pass('${ten.B.org}'::uuid)`);
      out[`${role} gate row B`] = await as(
        role,
        `insert into kill_switch_gates values ('org:${ten.B.org}')`,
      );
      out[`${role} hold row`] = await as(
        role,
        "select 1 from kill_switch_locks where scope_key = 'global' for update",
      );
    }
    const denied = (what: string) => new RegExp(`^42501 permission denied for ${what}$`);
    for (const role of ["levyrail_app", "levyrail_auth"]) {
      expect(out[`${role} global on`]).toMatch(denied("function set_global_kill_switch"));
      expect(out[`${role} pass A`]).toMatch(denied("function kill_switch_pass"));
      expect(out[`${role} pass B`]).toMatch(denied("function kill_switch_pass"));
      expect(out[`${role} gate row B`]).toMatch(denied("table kill_switch_gates"));
      expect(out[`${role} hold row`]).toMatch(denied("table kill_switch_locks"));
    }
  });
});
