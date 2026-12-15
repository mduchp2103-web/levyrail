// REAL POSTGRES, ADR-015 §2.4: in `development` every connection of the worker's pool takes the
// role `levyrail_worker` before any query runs (the API's auth pool does the same with
// levyrail_auth). Elsewhere the pool leaves the login's own role alone: there the worker's login
// starts in the group by `ALTER ROLE … SET role`. Tenants A and B: RLS still separates them
// under the dev role. The one role this file creates has a unique name and is dropped at the end;
// no shared group is changed (roles are cluster-wide).
import { randomBytes } from "node:crypto";
import { withOrg } from "@levyrail/db";
import * as schema from "@levyrail/db";
import type { RuntimeEnv } from "@levyrail/contracts";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { createWorkerPool } from "../src/main.js";

describePg("the worker pool takes the worker's role in development (ADR-015 §2.4)", () => {
  let pgx: FreshPostgres;
  let url: string;
  const ten = {} as Record<"A" | "B", Tenant>;
  const plain = `c1_devrole_${randomBytes(4).toString("hex")}`;
  const plainPw = randomBytes(12).toString("hex");
  const pools: pg.Pool[] = [];
  const pool = (u: string, env?: RuntimeEnv) => {
    const p = createWorkerPool(u, 5_000, 3, env);
    pools.push(p);
    return p;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    const r = await queryRows<{ name: string }>(pgx.admin, sql`select current_database() as name`);
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${r[0]?.name ?? ""}`;
    url = u.toString();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 1, org));
    }
    // A login that is a member of no group: it may not take levyrail_worker.
    await pgx.admin.execute(
      sql.raw(`create role ${plain} login nosuperuser noinherit password '${plainPw}'`),
    );
  });
  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
    await pgx.admin.execute(sql.raw(`drop role if exists ${plain}`));
    await pgx.close();
  });

  const roleOf = async (p: pg.Pool) =>
    (await p.query<{ r: string }>("select current_user::text as r")).rows[0]?.r;

  it("development: every connection is levyrail_worker, and RLS still separates two tenants", async () => {
    const p = pool(url, "development");
    const clients = await Promise.all([p.connect(), p.connect(), p.connect()]);
    try {
      for (const c of clients)
        expect((await c.query<{ r: string }>("select current_user::text as r")).rows[0]?.r).toBe(
          "levyrail_worker",
        );
    } finally {
      for (const c of clients) c.release();
    }
    const db = drizzle(p, { schema }) as unknown as typeof pgx.app;
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(db, ten[k].org, (tx) =>
        queryRows<{ id: string }>(tx, sql`select id from cms_sites`),
      );
      expect(seen.map((s) => s.id)).toEqual([ten[k].site]);
    }
  });

  it.each(["staging", "production", undefined] as const)(
    "%s: the pool leaves the login's own role as it is",
    async (env) => {
      const login = (await roleOf(pool(url))) ?? "";
      expect(login).not.toBe("levyrail_worker");
      expect(await roleOf(pool(url, env))).toBe(login);
    },
  );

  it("development: a login that may not take levyrail_worker cannot connect at all: the role is refused at start-up, before any query", async () => {
    const u = new URL(url);
    u.username = plain;
    u.password = plainPw;
    const err = await pool(u.toString(), "development")
      .query("select 1")
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/permission denied to set role "levyrail_worker"/);
    // The same login without the dev option connects as itself: the refusal is the option's.
    expect(await roleOf(pool(u.toString(), "staging"))).toBe(plain);
  });

  it("development: a URL that sets its own options is refused, since it would replace the role", () => {
    const u = new URL(url);
    u.searchParams.set("options", "-c search_path=public");
    expect(() => createWorkerPool(u.toString(), 5_000, 3, "development")).toThrow(
      /must not set options in development/,
    );
    // Elsewhere the URL is the operator's: unchanged.
    const p = pool(u.toString(), "staging");
    expect(p).toBeDefined();
  });
});
