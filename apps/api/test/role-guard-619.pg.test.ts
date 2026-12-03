// REAL POSTGRES: issue #619. The API asks the catalog test of `packages/db` (one copy), so the
// refusals added there after #551 (#622, #674) hold for the wired API process too: each login
// below started the API while it kept its own copy of the query.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import * as db from "@levyrail/db";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import * as guard from "../src/role-guard.js";
import { main } from "../src/main.js";

const base = {
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "s".repeat(40),
  LEVYRAIL_IP_HASH_KEY: "i".repeat(40),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  PORT: "0",
  LEVYRAIL_ENV: "production",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
};
const PASSWORD = "guard-619-password";

describePg("#619: the API refuses what the shared login test refuses (real Postgres)", () => {
  let pgdb: FreshPostgres;
  let dbName: string;
  let tag: string;
  const roles: string[] = [];

  const urlFor = (role: string): string => {
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${dbName}`;
    u.username = role;
    u.password = PASSWORD;
    return u.toString();
  };
  const makeRole = async (name: string, attrs: string): Promise<string> => {
    const role = `lg_${tag}_${name}`;
    roles.push(role);
    await pgdb.admin.execute(sql.raw(`create role ${role} login password '${PASSWORD}' ${attrs}`));
    return role;
  };
  const refused = async (role: string) => {
    const err = await main({ ...base, DATABASE_URL: urlFor(role) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(guard.ROLE_REFUSED);
  };

  beforeAll(async () => {
    pgdb = await freshPostgres();
    tag = randomBytes(4).toString("hex");
    const r: unknown = await pgdb.admin.execute(sql`select current_database() as name`);
    dbName = (r as { rows: { name: string }[] }).rows[0]?.name ?? "";
  });
  afterAll(async () => {
    await pgdb.close();
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    for (const r of roles) await c.query(`drop role if exists ${r}`);
    await c.end();
  });

  it("there is one copy: the API's names are the ones of packages/db", () => {
    expect(guard.assertRuntimeLogin).toBe(db.assertRuntimeLogin);
    expect(guard.RoleGuardError).toBe(db.RoleGuardError);
    expect(guard.ROLE_REFUSED).toBe(db.ROLE_REFUSED);
    expect(guard.ROLE_UNCHECKED).toBe(db.ROLE_UNCHECKED);
  });

  it("a login shaped like the one apps/migrate creates (NOINHERIT, SET role) still starts", async () => {
    const role = await makeRole("runtime", "noinherit nocreaterole in role levyrail_app");
    await pgdb.admin.execute(sql.raw(`alter role ${role} set role = levyrail_app`));
    const api = await main({ ...base, DATABASE_URL: urlFor(role) });
    await api.close();
  });

  it("a CREATEROLE login is refused (#674)", async () => {
    await refused(await makeRole("createrole", "createrole in role levyrail_app"));
  });

  it("a REPLICATION login is refused (#674)", async () => {
    await refused(await makeRole("repl", "replication in role levyrail_app"));
  });

  it("a member of pg_read_all_data is refused (#674)", async () => {
    await refused(await makeRole("readall", "in role levyrail_app, pg_read_all_data"));
  });

  it("one login that is a member of both levyrail_app and levyrail_auth is refused (#674)", async () => {
    await refused(await makeRole("both", "in role levyrail_app, levyrail_auth"));
  });

  it("a login with CREATE on schema public is refused (#674)", async () => {
    const role = await makeRole("create", "in role levyrail_app");
    await pgdb.admin.execute(sql.raw(`grant create on schema public to ${role}`));
    await refused(role);
  });

  it("a login that owns a function of schema public is refused (#622)", async () => {
    const role = await makeRole("fnowner", "in role levyrail_app");
    await pgdb.admin.execute(
      sql.raw(`create function public.guard_619_${tag}() returns int language sql as 'select 1'`),
    );
    await pgdb.admin.execute(sql.raw(`alter function public.guard_619_${tag}() owner to ${role}`));
    await refused(role);
  });
});
