// REAL POSTGRES: issue #674 (C4, review of #661). Logins that have no table, no BYPASSRLS and
// are no superuser, yet reach past row-level security another way. `assertRuntimeLogin` refuses
// each of them; the runtime login (member of `levyrail_app` only) and the auth login (member of
// `levyrail_auth` only) pass. Two databases with the full schema: a privilege on one database
// or on its schema says nothing about the other. Roles are cluster-wide: random suffix, dropped
// at the end.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, ROLE_REFUSED, assertRuntimeLogin } from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const PASSWORD = "guard-test-password";

describePg("assertRuntimeLogin refuses the logins of issue #674", () => {
  const dbs: FreshPostgres[] = [];
  const names: string[] = [];
  const roles: string[] = [];
  const tag = randomBytes(4).toString("hex");

  const admin = (i: number): Db => {
    const db = dbs[i];
    if (db === undefined) throw new Error("no database");
    return db.admin;
  };
  const run = (i: number, text: string) => admin(i).execute(sql.raw(text));
  const makeRole = async (name: string, attributes = ""): Promise<string> => {
    const role = `g674_${tag}_${name}`;
    roles.push(role);
    await run(0, `create role ${role} login password '${PASSWORD}' ${attributes}`);
    return role;
  };
  /** The guard's verdict for `role` logged in to database `i`: "ok" or the error's message. */
  const verdict = async (role: string, i: number, options?: string): Promise<string> => {
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${names[i] ?? ""}`;
    u.username = role;
    u.password = PASSWORD;
    if (options !== undefined) u.searchParams.set("options", options);
    const pool = new pg.Pool({ connectionString: u.toString(), max: 1 });
    try {
      await assertRuntimeLogin(pool);
      return "ok";
    } catch (e) {
      return e instanceof Error ? e.message : "error";
    } finally {
      await pool.end();
    }
  };
  const both = async (role: string) => [await verdict(role, 0), await verdict(role, 1)];

  beforeAll(async () => {
    for (let i = 0; i < 2; i += 1) {
      const db = await freshPostgres();
      dbs.push(db);
      const [r] = await queryRows<{ name: string }>(
        db.admin,
        sql`select current_database() as name`,
      );
      names.push(r?.name ?? "");
    }
  });
  afterAll(async () => {
    for (const db of dbs) await db.close(); // drops the databases first, then the roles
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    for (const r of roles) await c.query(`drop role if exists ${r}`);
    await c.end();
  });

  it("CREATEROLE and REPLICATION: the login's own attribute, and a member of a role that has it (also NOINHERIT)", async () => {
    for (const attribute of ["createrole", "replication"]) {
      const own = await makeRole(`own_${attribute}`);
      await run(0, `grant levyrail_app to ${own}`);
      expect(await both(own)).toEqual(["ok", "ok"]);
      await run(0, `alter role ${own} ${attribute}`);
      expect(await both(own)).toEqual([ROLE_REFUSED, ROLE_REFUSED]);

      const group = await makeRole(`grp_${attribute}`, attribute);
      const member = await makeRole(`mem_${attribute}`, "noinherit");
      expect(await both(member)).toEqual(["ok", "ok"]);
      await run(0, `grant ${group} to ${member}`);
      expect(await both(member)).toEqual([ROLE_REFUSED, ROLE_REFUSED]);
    }
  });

  it("a member of pg_read_all_data or pg_write_all_data is refused", async () => {
    for (const predefined of ["pg_read_all_data", "pg_write_all_data"]) {
      const role = await makeRole(predefined.replace("pg_", "").replace("_all_data", "all"));
      await run(0, `grant levyrail_app to ${role}`);
      expect(await both(role)).toEqual(["ok", "ok"]);
      await run(0, `grant ${predefined} to ${role}`);
      expect(await both(role)).toEqual([ROLE_REFUSED, ROLE_REFUSED]);
    }
  });

  it("one login in both levyrail_auth and levyrail_app is refused; a login in one of them passes, whichever role is in effect", async () => {
    const app = await makeRole("app");
    const auth = await makeRole("auth");
    const dual = await makeRole("dual");
    await run(0, `grant levyrail_app to ${app}`);
    await run(0, `grant levyrail_auth to ${auth}`);
    await run(0, `grant levyrail_app to ${dual}`);
    expect(await both(dual)).toEqual(["ok", "ok"]);
    await run(0, `grant levyrail_auth to ${dual}`);
    expect(await both(dual)).toEqual([ROLE_REFUSED, ROLE_REFUSED]);
    // The role in effect is plain, the login is not: still refused.
    expect(await verdict(dual, 0, "-c role=levyrail_app")).toBe(ROLE_REFUSED);
    expect(await both(app)).toEqual(["ok", "ok"]);
    expect(await both(auth)).toEqual(["ok", "ok"]);
    expect(await verdict(app, 1, "-c role=levyrail_app")).toBe("ok");
    expect(await verdict(auth, 1, "-c role=levyrail_auth")).toBe("ok");
  });

  it("CREATE on schema public or on the database is refused there and only there; through a group as well", async () => {
    const onSchema = await makeRole("schemacreate");
    const onDb = await makeRole("dbcreate");
    const group = await makeRole("creategroup");
    const member = await makeRole("createmember", "noinherit");
    await run(0, `grant ${group} to ${member}`);
    for (const r of [onSchema, onDb, member]) expect(await both(r)).toEqual(["ok", "ok"]);

    await run(0, `grant create on schema public to ${onSchema}`);
    expect(await both(onSchema)).toEqual([ROLE_REFUSED, "ok"]);
    await run(1, `grant create on database "${names[1] ?? ""}" to ${onDb}`);
    expect(await both(onDb)).toEqual(["ok", ROLE_REFUSED]);
    // USAGE on the schema and CONNECT or TEMPORARY on the database are not CREATE.
    const plain = await makeRole("plain");
    await run(0, `grant usage on schema public to ${plain}`);
    await run(0, `grant connect, temporary on database "${names[0] ?? ""}" to ${plain}`);
    expect(await both(plain)).toEqual(["ok", "ok"]);

    await run(1, `grant create on schema public to ${group}`);
    expect(await both(group)).toEqual(["ok", ROLE_REFUSED]);
    // The member does not inherit the group's rights, but it can SET ROLE into the group.
    expect(await both(member)).toEqual(["ok", ROLE_REFUSED]);
  });
});
