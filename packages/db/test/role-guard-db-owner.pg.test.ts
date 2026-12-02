// REAL POSTGRES: issue #622 (review of #620, F1). A login that owns the database, or schema
// `public`, owns no table and has no privileged attribute, yet can drop and re-create every
// tenant table without row-level security. `assertRuntimeLogin` refuses it; the runtime login
// (member of `levyrail_app` only) passes. Two databases (each with the full schema): owning
// one says nothing about the other. Roles are cluster-wide: random suffix, dropped at the end.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, ROLE_REFUSED, assertRuntimeLogin } from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const PASSWORD = "guard-test-password";

describePg(
  "assertRuntimeLogin refuses the owner of the database or of schema public (#622)",
  () => {
    const dbs: FreshPostgres[] = [];
    const names: string[] = [];
    const roles: string[] = [];
    const tag = randomBytes(4).toString("hex");

    const makeRole = async (name: string): Promise<string> => {
      const role = `dbo_${tag}_${name}`;
      roles.push(role);
      await admin(0).execute(sql.raw(`create role ${role} login password '${PASSWORD}'`));
      return role;
    };
    const admin = (i: number): Db => {
      const db = dbs[i];
      if (db === undefined) throw new Error("no database");
      return db.admin;
    };
    /** The guard's verdict for `role` logged in to database `i`: "ok" or the error's message. */
    const verdict = async (role: string, i: number): Promise<string> => {
      const u = new URL(process.env.DATABASE_URL ?? "");
      u.pathname = `/${names[i] ?? ""}`;
      u.username = role;
      u.password = PASSWORD;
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

    it("the runtime login passes in both databases; the owner of one database is refused there and only there", async () => {
      const runtime = await makeRole("runtime");
      await admin(0).execute(sql.raw(`grant levyrail_app to ${runtime}`));
      const owner = await makeRole("dbowner");
      await admin(0).execute(sql.raw(`grant levyrail_app to ${owner}`));
      expect([await verdict(runtime, 0), await verdict(runtime, 1)]).toEqual(["ok", "ok"]);
      expect([await verdict(owner, 0), await verdict(owner, 1)]).toEqual(["ok", "ok"]);

      await admin(0).execute(sql.raw(`alter database "${names[0] ?? ""}" owner to ${owner}`));
      // It owns no table and has no attribute: only the database.
      const [facts] = await queryRows<{ tables: number; plain: boolean }>(
        admin(0),
        sql`select (select count(*)::int from pg_class t join pg_roles o on o.oid = t.relowner
                   where o.rolname = ${owner}) as tables,
                 (select not (rolsuper or rolbypassrls or rolcreatedb or rolcreaterole)
                    from pg_roles where rolname = ${owner}) as plain`,
      );
      expect(facts).toEqual({ tables: 0, plain: true });
      expect(await verdict(owner, 0)).toBe(ROLE_REFUSED);
      expect(await verdict(owner, 1)).toBe("ok");
      expect([await verdict(runtime, 0), await verdict(runtime, 1)]).toEqual(["ok", "ok"]);
    });

    it("a member of the database owner, and the owner of schema public, are refused as well", async () => {
      const group = await makeRole("ownergroup");
      const member = await makeRole("member");
      await admin(1).execute(sql.raw(`grant ${group} to ${member}`));
      await admin(1).execute(sql.raw(`alter database "${names[1] ?? ""}" owner to ${group}`));
      expect(await verdict(member, 1)).toBe(ROLE_REFUSED);
      expect(await verdict(member, 0)).toBe("ok"); // database 0 has another owner

      const schemaOwner = await makeRole("schemaowner");
      expect(await verdict(schemaOwner, 0)).toBe("ok");
      await admin(0).execute(sql.raw(`alter schema public owner to ${schemaOwner}`));
      expect(await verdict(schemaOwner, 0)).toBe(ROLE_REFUSED);
      expect(await verdict(schemaOwner, 1)).toBe("ok");
    });

    it("the database owner is refused also when schema public has another owner; so is a NOINHERIT member of it", async () => {
      // Database 1 is owned by `ownergroup` (previous case). Give schema public to the superuser:
      // only the database arm of the check can refuse now.
      await admin(1).execute(sql.raw(`alter schema public owner to session_user`));
      const group = roles.find((r) => r.endsWith("_ownergroup")) ?? "";
      expect(await verdict(group, 1)).toBe(ROLE_REFUSED);
      const quiet = await makeRole("noinherit");
      await admin(1).execute(sql.raw(`alter role ${quiet} noinherit`));
      await admin(1).execute(sql.raw(`grant ${group} to ${quiet}`));
      expect(await verdict(quiet, 1)).toBe(ROLE_REFUSED);
      expect(await verdict(quiet, 0)).toBe("ok");
    });

    it("the owner of a function of schema public, and a member of a server-program or server-file role, are refused", async () => {
      const fnOwner = await makeRole("fnowner");
      expect(await verdict(fnOwner, 0)).toBe("ok");
      await admin(0).execute(
        sql.raw(`alter function public.app_org_visible(uuid) owner to ${fnOwner}`),
      );
      expect(await verdict(fnOwner, 0)).toBe(ROLE_REFUSED);
      expect(await verdict(fnOwner, 1)).toBe("ok"); // the same function of the other database is not its

      for (const [short, predefined] of [
        ["program", "pg_execute_server_program"],
        ["write", "pg_write_server_files"],
        ["read", "pg_read_server_files"],
      ] as const) {
        const role = await makeRole(short);
        expect(await verdict(role, 1)).toBe("ok");
        await admin(1).execute(sql.raw(`grant ${predefined} to ${role}`));
        expect(await verdict(role, 1)).toBe(ROLE_REFUSED);
      }
      // The plain runtime login still passes everywhere.
      const runtime = roles.find((r) => r.endsWith("_runtime")) ?? "";
      expect([await verdict(runtime, 0), await verdict(runtime, 1)]).toEqual(["ok", "ok"]);
    });
  },
);
