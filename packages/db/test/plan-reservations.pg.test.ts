// REAL POSTGRES: migration 0120 (ADR-022 PR 2b; §4 "reserve a place", §2.7 hardening, §5 items 7a
// and 8). `plan_reservations` is a global table (no tenant data, §2.7): row-level security on, no
// policy, no grant to any runtime role; `reserve_plan` is its only writer and keeps the first row
// of an (email, plan), rewriting it unchanged so a known address costs what a new one does. §2.7 puts §5 item 8 in the place of a two-tenant test for this table.
import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type PlanReservationInput, ReservePlanError, reservePlan } from "../src/index.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type Row = {
  email: string;
  plan: string;
  clients: number;
  consent_text_version: string;
  consented_at: string;
  created_at: string;
  whole: string;
};

const ok = (over: Partial<PlanReservationInput> = {}): PlanReservationInput => ({
  email: "first@example.com",
  plan: "plan_1",
  clients: 3,
  consent: true,
  consentTextVersion: "plan-reservation-v0",
  ...over,
});

describePg("plan_reservations and reserve_plan (0120, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  const addr = (tag: string) => `${tag}${String(++n)}@example.com`;

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The stored rows of one address, read as the owner (no runtime role can read the table). */
  const rowsOf = (email: string) =>
    queryRows<Row>(
      pgx.admin,
      sql`select email, plan, clients, consent_text_version,
                 consented_at::text as consented_at, created_at::text as created_at,
                 r::text as whole
            from public.plan_reservations r where email = ${email} order by plan`,
    );

  it("stores the address lower-cased with the database clock, and a repeat leaves the first row byte-identical", async () => {
    const email = addr("Mixed.Case+Tag");
    const [before] = await queryRows<{ t: string }>(pgx.admin, sql`select now()::text as t`);
    await reservePlan(pgx.app, ok({ email, clients: 7 }));
    const [after] = await queryRows<{ t: string }>(pgx.admin, sql`select now()::text as t`);
    const lower = email.toLowerCase();
    const [first, ...more] = await rowsOf(lower);
    expect(more).toEqual([]);
    expect(first).toMatchObject({
      email: lower,
      plan: "plan_1",
      clients: 7,
      consent_text_version: "plan-reservation-v0",
    });
    // Dots and `+tag` are kept: lower-casing is the only normalisation.
    expect(first?.email).toContain("mixed.case+tag");
    const [inWindow] = await queryRows<{ ok: boolean }>(
      pgx.admin,
      sql`select ${first?.consented_at ?? ""}::timestamptz between ${before?.t ?? ""}::timestamptz
                 and ${after?.t ?? ""}::timestamptz as ok`,
    );
    expect(inWindow?.ok).toBe(true);
    // The same address in another case, other clients and another valid version: no change.
    await reservePlan(
      pgx.app,
      ok({ email: email.toUpperCase(), clients: 900, consentTextVersion: "plan-reservation-v9" }),
    );
    await reservePlan(pgx.app, ok({ email: lower, clients: 1 }));
    expect(await rowsOf(lower)).toEqual([first]);
    // Another plan is another row.
    await reservePlan(pgx.app, ok({ email: lower, plan: "plan_3", clients: 2 }));
    expect((await rowsOf(lower)).map((r) => [r.plan, r.clients])).toEqual([
      ["plan_1", 7],
      ["plan_3", 2],
    ]);
  });

  it("returns nothing, the same for a new and a known (email, plan)", async () => {
    const email = addr("same");
    const call = () =>
      queryRows<{ r: unknown }>(
        pgx.app,
        sql`select reserve_plan(${email}, 'plan_2', 5, true, 'plan-reservation-v0') as r`,
      );
    const fresh = await call();
    const known = await call();
    // A void result: one row with no value, identical whether a row was inserted or not.
    expect(fresh).toHaveLength(1);
    expect(["", null]).toContain(fresh[0]?.r);
    expect(known).toEqual(fresh);
    expect(await rowsOf(email)).toHaveLength(1);
  });

  it("a known (email, plan) writes as a new one does, so the commit's cost does not tell them apart", async () => {
    // A transaction id is assigned only when a row is written; without one the commit is read-only
    // and skips the WAL flush, which an anonymous caller could time (ADR-022 §4).
    const writes = (email: string) =>
      pgx.app.transaction(async (tx) => {
        await reservePlan(tx, ok({ email, plan: "plan_2" }));
        const [x] = await queryRows<{ wrote: boolean }>(
          tx,
          sql`select pg_current_xact_id_if_assigned() is not null as wrote`,
        );
        return x?.wrote;
      });
    const email = addr("timing");
    expect(await writes(email)).toBe(true);
    const [first] = await rowsOf(email);
    expect(await writes(email)).toBe(true);
    expect(await rowsOf(email)).toEqual([first]);
  });

  it("one spelling per address: the NFC form is stored, its NFD twin is refused by the function and the table", async () => {
    const nfc = `\u00e9${addr("accent")}`;
    await reservePlan(pgx.app, ok({ email: nfc }));
    expect((await rowsOf(nfc)).map((r) => r.email)).toEqual([nfc]);
    const nfd = nfc.normalize("NFD");
    expect(nfd).not.toBe(nfc);
    await expectDbError(reservePlan(pgx.app, ok({ email: nfd })), /invalid email/);
    await expectDbError(
      pgx.admin.execute(
        sql`insert into plan_reservations (id, email, plan, clients, consent_text_version, consented_at)
            values (gen_random_uuid(), ${nfd}, 'plan_1', 1, 'v0', now())`,
      ),
      /plan_reservations_email_nfc/,
    );
    expect(await rowsOf(nfd)).toEqual([]);
  });

  it("concurrent repeats of one (email, plan) store one row and none of them fails", async () => {
    const email = addr("race");
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => reservePlan(pgx.app, ok({ email, clients: i + 1 }))),
    );
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    const rows = await rowsOf(email);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.clients).toBeGreaterThanOrEqual(1);
  });

  it("refuses a bad plan, clients, consent, consent_text_version or address, stores nothing, and never echoes the address", async () => {
    const email = addr("refused");
    const bad: [Partial<PlanReservationInput>, RegExp][] = [
      [{ plan: "plan_4" }, /unknown plan/],
      [{ plan: "PLAN_1" }, /unknown plan/],
      [{ plan: "" }, /unknown plan/],
      [{ clients: 0 }, /clients must be 1 to 1000/],
      [{ clients: 1001 }, /clients must be 1 to 1000/],
      [{ clients: -5 }, /clients must be 1 to 1000/],
      [{ consent: false }, /consent is required/],
      [{ consentTextVersion: "" }, /invalid consent_text_version/],
      [{ consentTextVersion: "plan-reservation-v0\n" }, /invalid consent_text_version/],
      [{ consentTextVersion: "Plan-v1" }, /invalid consent_text_version/],
      [{ consentTextVersion: "-v1" }, /invalid consent_text_version/],
      [{ consentTextVersion: "v1 " }, /invalid consent_text_version/],
      [{ consentTextVersion: `v${"1".repeat(63)}` }, /invalid consent_text_version/],
      [{ email: "no-at-sign.example.com" }, /invalid email/],
      [{ email: ` ${email}` }, /invalid email/],
      [{ email: `a${email}\n` }, /invalid email/],
      [{ email: "two@at@example.com" }, /invalid email/],
      [{ email: "x​@example.com" }, /invalid email/],
      [{ email: `${"a".repeat(250)}@example.com` }, /invalid email/],
      [{ email: "a@" }, /invalid email/],
      // NFD (e + combining acute): refused, never stored as a second spelling of the NFC address.
      [{ email: `e\u0301${email}` }, /invalid email/],
    ];
    for (const [over, msg] of bad) {
      const input = ok({ email, ...over });
      let whole = "";
      let thrown: unknown;
      await expectDbError(
        reservePlan(pgx.app, input).catch((e: unknown) => {
          // Everything a logger could print: every field (detail, where, query, params, cause …).
          whole = inspect(e, { depth: 10, showHidden: true });
          thrown = e;
          throw e;
        }),
        msg,
      );
      expect(thrown).toBeInstanceOf(ReservePlanError);
      expect((thrown as ReservePlanError).code).toBe("22023");
      expect(whole).toContain("reserve_plan: ");
      // Not the address as sent, nor its local part (the stack's package paths hold other "@"s).
      expect(whole).not.toContain(input.email);
      expect(whole).not.toContain(email.split("@")[0] ?? email);
    }
    // A null in any argument is refused too.
    for (const args of [
      sql`null, 'plan_1', 1, true, 'v0'`,
      sql`${email}, null, 1, true, 'v0'`,
      sql`${email}, 'plan_1', null, true, 'v0'`,
      sql`${email}, 'plan_1', 1, null, 'v0'`,
      sql`${email}, 'plan_1', 1, true, null`,
    ]) {
      await expectDbError(pgx.app.execute(sql`select reserve_plan(${args})`), /^reserve_plan: /);
    }
    expect(await rowsOf(email)).toEqual([]);
    const [all] = await queryRows<{ c: number }>(
      pgx.admin,
      sql`select count(*)::int as c from plan_reservations where email like 'refused%' or email like '%refused%'`,
    );
    expect(all?.c).toBe(0);
  });

  it("any other database error comes back fixed, with its SQLSTATE and without the address (C4 S1)", async () => {
    // Setup only, as the owner: a table check the function does not know, so an input the
    // function accepts fails at the table with a check violation whose detail names the row.
    await pgx.adminPool.query(
      "alter table plan_reservations add constraint plan_reservations_test_trap check (email not like 'trap%') not valid",
    );
    try {
      const email = addr("trap");
      let thrown: unknown;
      await reservePlan(pgx.app, ok({ email })).catch((e: unknown) => {
        thrown = e;
      });
      expect(thrown).toBeInstanceOf(ReservePlanError);
      expect(thrown).toMatchObject({ message: "reserve_plan failed", code: "23514" });
      const whole = inspect(thrown, { depth: 10, showHidden: true });
      expect(whole).not.toContain(email);
      expect(whole).not.toContain(email.split("@")[0] ?? email);
      expect(await rowsOf(email)).toEqual([]);
    } finally {
      await pgx.adminPool.query(
        "alter table plan_reservations drop constraint plan_reservations_test_trap",
      );
    }
  });

  it("the table repeats every rule, so even the owner cannot store what the function refuses", async () => {
    const base = sql`gen_random_uuid(), 'owner@example.com', 'plan_1', 1, 'v0', now()`;
    await pgx.admin.execute(
      sql`insert into plan_reservations (id, email, plan, clients, consent_text_version, consented_at) values (${base})`,
    );
    for (const [cols, re] of [
      [
        sql`gen_random_uuid(), 'Owner2@example.com', 'plan_1', 1, 'v0', now()`,
        /plan_reservations_email/,
      ],
      [
        sql`gen_random_uuid(), 'owner3@example.com', 'plan_9', 1, 'v0', now()`,
        /plan_reservations_plan_known/,
      ],
      [
        sql`gen_random_uuid(), 'owner4@example.com', 'plan_1', 0, 'v0', now()`,
        /plan_reservations_clients_range/,
      ],
      [
        sql`gen_random_uuid(), 'owner5@example.com', 'plan_1', 1, 'V0', now()`,
        /plan_reservations_consent_text_version_format/,
      ],
      [
        sql`gen_random_uuid(), 'owner@example.com', 'plan_1', 2, 'v1', now()`,
        /plan_reservations_email_plan_key/,
      ],
    ] as const) {
      await expectDbError(
        pgx.admin.execute(
          sql`insert into plan_reservations (id, email, plan, clients, consent_text_version, consented_at) values (${cols})`,
        ),
        re,
      );
    }
  });

  it("no runtime role can read or write the table; RLS is on with no policy; no IP or header column exists", async () => {
    const email = addr("direct");
    await expectDbError(
      pgx.app.execute(
        sql`insert into plan_reservations (id, email, plan, clients, consent_text_version, consented_at)
            values (gen_random_uuid(), ${email}, 'plan_1', 1, 'v0', now())`,
      ),
      /permission denied/,
    );
    await expectDbError(
      pgx.app.execute(sql`select count(*) from plan_reservations`),
      /permission denied/,
    );
    await expectDbError(
      pgx.app.execute(sql`update plan_reservations set clients = 2`),
      /permission denied/,
    );
    await expectDbError(pgx.app.execute(sql`delete from plan_reservations`), /permission denied/);
    await expectDbError(
      pgx.worker.execute(sql`select count(*) from plan_reservations`),
      /permission denied/,
    );
    const grants = await queryRows<{ role: string; priv: string }>(
      pgx.admin,
      sql`select r.rolname::text as role, p.priv
            from pg_roles r
           cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) as p(priv)
           where r.rolname in ('levyrail_app', 'levyrail_worker', 'levyrail_auth', 'levyrail_ops')
             and has_table_privilege(r.oid, 'public.plan_reservations', p.priv)`,
    );
    expect(grants).toEqual([]);
    const [rls] = await queryRows<{ on: boolean; policies: number; acl: string | null }>(
      pgx.admin,
      sql`select c.relrowsecurity as on,
                 (select count(*)::int from pg_policies p where p.tablename = 'plan_reservations') as policies,
                 c.relacl::text as acl
            from pg_class c where c.oid = 'public.plan_reservations'::regclass`,
    );
    expect(rls).toMatchObject({ on: true, policies: 0 });
    expect(rls?.acl ?? "").not.toMatch(/(^|[{,])=/);
    const cols = await queryRows<{ c: string }>(
      pgx.admin,
      sql`select column_name::text as c from information_schema.columns
           where table_schema = 'public' and table_name = 'plan_reservations' order by ordinal_position`,
    );
    expect(cols.map((c) => c.c)).toEqual([
      "id",
      "email",
      "plan",
      "clients",
      "consent_text_version",
      "consented_at",
      "created_at",
    ]);
  });

  it("only the app role (and the worker, by inheritance) may run reserve_plan; PUBLIC, auth and ops may not; search_path is pinned", async () => {
    const roles = await queryRows<{ role: string; run: boolean }>(
      pgx.admin,
      sql`select r.rolname::text as role,
                 has_function_privilege(r.oid, 'reserve_plan(text,text,integer,boolean,text)', 'EXECUTE') as run
            from pg_roles r
           where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')
           order by 1`,
    );
    expect(roles.filter((r) => r.run).map((r) => r.role)).toEqual([
      "levyrail_app",
      "levyrail_worker",
    ]);
    const [fn] = await queryRows<{
      definer: boolean;
      config: string[] | null;
      public_exec: boolean;
    }>(
      pgx.admin,
      sql`select p.prosecdef as definer, p.proconfig as config,
                 exists (select 1 from aclexplode(p.proacl) a
                          where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec
            from pg_proc p where p.oid = 'reserve_plan(text,text,integer,boolean,text)'::regprocedure`,
    );
    expect(fn).toEqual({
      definer: true,
      config: ["search_path=pg_catalog, public, pg_temp"],
      public_exec: false,
    });
  });

  it("a shadowing plan_reservations in pg_temp changes nothing: the row lands in the real table", async () => {
    const email = addr("shadow");
    const client = await pgx.adminPool.connect();
    try {
      await client.query("begin");
      await client.query(
        "create temp table plan_reservations (id uuid, email text, plan text, clients integer, consent_text_version text, consented_at timestamptz, created_at timestamptz default now()) on commit drop",
      );
      await client.query("set local search_path = pg_temp, public");
      await client.query(
        "select public.reserve_plan($1, 'plan_2', 4, true, 'plan-reservation-v0')",
        [email],
      );
      const shadow = await client.query("select count(*)::int as c from pg_temp.plan_reservations");
      expect(shadow.rows[0]).toEqual({ c: 0 });
      await client.query("commit");
    } finally {
      client.release();
    }
    expect((await rowsOf(email)).map((r) => [r.plan, r.clients])).toEqual([["plan_2", 4]]);
  });
});
