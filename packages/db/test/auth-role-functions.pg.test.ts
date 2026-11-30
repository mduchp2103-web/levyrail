// AUTH_ROLE_FUNCTIONS is exactly what levyrail_auth may execute after all migrations, and the
// role holds no privilege on any relation (ADR-005a). Each grant below is made and rolled back.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  AUTH_ROLE_FUNCTIONS,
  AUTH_ROLE_FUNCTIONS_SQL,
  AUTH_ROLE_RELATIONS_SQL,
  type Db,
} from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg("the reach of the auth role", () => {
  let pgx: FreshPostgres;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });
  const functions = async (db: Db = pgx.admin) =>
    (await queryRows<{ sig: string }>(db, sql.raw(AUTH_ROLE_FUNCTIONS_SQL))).map((r) => r.sig);
  const relations = async (db: Db = pgx.admin) =>
    (await queryRows<{ rel: string }>(db, sql.raw(AUTH_ROLE_RELATIONS_SQL))).map((r) => r.rel);
  /** Runs the statements as the owner, reads both lists, and rolls everything back. */
  const after = async (...statements: string[]) => {
    let seen: { functions: string[]; relations: string[] } | undefined;
    await pgx.admin
      .transaction(async (tx) => {
        for (const s of statements) await tx.execute(sql.raw(s));
        seen = { functions: await functions(tx), relations: await relations(tx) };
        tx.rollback();
      })
      .catch((e: unknown) => {
        if (!(e instanceof Error) || !/rollback/i.test(e.message)) throw e;
      });
    if (seen === undefined) throw new Error("the statements did not run");
    return seen;
  };

  it("the exported list is the database's list: sorted, unique, resolvable, path-independent", async () => {
    expect(await functions()).toEqual([...AUTH_ROLE_FUNCTIONS]);
    expect([...AUTH_ROLE_FUNCTIONS]).toEqual([...new Set(AUTH_ROLE_FUNCTIONS)].sort());
    expect(Object.isFrozen(AUTH_ROLE_FUNCTIONS)).toBe(true);
    // Every entry names exactly one existing function for to_regprocedure.
    const resolved = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(to_regprocedure(q))::int as n from unnest(${sql.raw(
        `array[${AUTH_ROLE_FUNCTIONS.map((q) => `'${q}'`).join(", ")}]::text[]`,
      )}) q`,
    );
    expect(resolved).toEqual([{ n: AUTH_ROLE_FUNCTIONS.length }]);
    // The same answer whatever the caller's search_path.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local search_path = pg_catalog`);
      expect(await functions(tx)).toEqual([...AUTH_ROLE_FUNCTIONS]);
      await tx.execute(sql`set local search_path = pg_temp, public`);
      expect(await functions(tx)).toEqual([...AUTH_ROLE_FUNCTIONS]);
    });
  });

  it("one more executable function, by any path, changes the list", async () => {
    const cases: [string, string[], string][] = [
      [
        "a definer function of public granted by name",
        ["grant execute on function public.resolve_session(uuid, text) to levyrail_auth"],
        "public.resolve_session(uuid, text)",
      ],
      [
        "a definer function of public granted to PUBLIC",
        ["grant execute on function public.revoke_session(uuid) to public"],
        "public.revoke_session(uuid)",
      ],
      [
        "a definer function of another schema",
        [
          "create schema other",
          "grant usage on schema other to levyrail_auth",
          "create function other.peek() returns int language sql security definer set search_path = pg_catalog as 'select 1'",
        ],
        "other.peek()",
      ],
      [
        "an invoker function granted by name",
        [
          "create function public.plain(a int) returns int language sql as 'select a'",
          "revoke all on function public.plain(int) from public",
          "grant execute on function public.plain(int) to levyrail_auth",
        ],
        "public.plain(integer)",
      ],
      [
        "a procedure",
        [
          "create procedure public.act() language sql security definer set search_path = pg_catalog as 'select 1'",
        ],
        "public.act()",
      ],
    ];
    for (const [name, statements, sig] of cases) {
      const seen = await after(...statements);
      expect([name, seen.functions.includes(sig)]).toEqual([name, true]);
      expect([name, seen.functions]).not.toEqual([name, [...AUTH_ROLE_FUNCTIONS]]);
    }
    expect(await functions()).toEqual([...AUTH_ROLE_FUNCTIONS]);
  });

  it("the auth role holds no privilege on any relation, down to one column", async () => {
    expect(await relations()).toEqual([]);
    const cases: [string, string[], string][] = [
      ["select on a table", ["grant select on public.people to levyrail_auth"], "public.people"],
      [
        "insert only",
        ["grant insert on public.auth_events to levyrail_auth"],
        "public.auth_events",
      ],
      ["one column", ["grant select (email) on public.people to levyrail_auth"], "public.people"],
      ["references", ["grant references on public.users to levyrail_auth"], "public.users"],
      ["trigger", ["grant trigger on public.sessions to levyrail_auth"], "public.sessions"],
      [
        "through PUBLIC",
        ["grant select on public.organizations to public"],
        "public.organizations",
      ],
      [
        "a sequence",
        ["create sequence public.s1", "grant usage on sequence public.s1 to levyrail_auth"],
        "public.s1",
      ],
      [
        "a view",
        ["create view public.v1 as select 1 as one", "grant select on public.v1 to levyrail_auth"],
        "public.v1",
      ],
      [
        "another schema",
        [
          "create schema other",
          "create table other.t (a int)",
          "grant usage on schema other to levyrail_auth",
          "grant update on other.t to levyrail_auth",
        ],
        "other.t",
      ],
    ];
    for (const [name, statements, rel] of cases)
      expect([name, (await after(...statements)).relations]).toEqual([name, [rel]]);
    expect(await relations()).toEqual([]);
  });

  it("the auth role is a member of no role and cannot log in, create or bypass", async () => {
    const role = await queryRows<{
      s: boolean;
      b: boolean;
      l: boolean;
      c: boolean;
      member: string[];
    }>(
      pgx.admin,
      sql`select r.rolsuper as s, r.rolbypassrls as b, r.rolcanlogin as l, r.rolcreaterole as c,
                 array(select g.rolname from pg_auth_members m join pg_roles g on g.oid = m.roleid
                       where m.member = r.oid)::text[] as member
          from pg_roles r where r.rolname = 'levyrail_auth'`,
    );
    expect(role).toEqual([{ s: false, b: false, l: false, c: false, member: [] }]);
  });

  it("the app role can execute none of the auth role's functions", async () => {
    const rows = await queryRows<{ sig: string; app: boolean }>(
      pgx.admin,
      sql`select q as sig, has_function_privilege('levyrail_app', to_regprocedure(q), 'EXECUTE') as app
          from unnest(${sql.raw(
            `array[${AUTH_ROLE_FUNCTIONS.map((q) => `'${q}'`).join(", ")}]::text[]`,
          )}) q order by 1`,
    );
    expect(rows).toEqual(AUTH_ROLE_FUNCTIONS.map((sig) => ({ sig, app: false })));
  });
});
