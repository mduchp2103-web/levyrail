// REAL POSTGRES: infra/ops/account-lock.sh (ADR-005 §2.4, docs/lev-012/spec.md §5.3). The
// operator's way to lock and unlock a customer account. Two tenants without a parent (A, B) and
// an account X with two workspaces (W1, W2): the script locks X and its workspaces and nobody
// else, says nothing the customer must not read, and a hostile reason is data, not SQL.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { runMigrations } from "../../apps/migrate/src/main.js";

const adminUrl = process.env.DATABASE_URL;
if (adminUrl === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");
const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_lock_${suffix}`;
const runtimeRole = `levyrail_lk_${suffix}`;
const urlFor = (database: string) => {
  const u = new URL(adminUrl ?? "postgres://x@localhost/x");
  u.pathname = `/${database}`;
  return u.toString();
};
async function on<T>(url: string, f: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await f(c);
  } finally {
    await c.end();
  }
}
const owner = <T>(f: (c: pg.Client) => Promise<T>) => on(urlFor(dbName), f);
/** The first row of a query as the owner, typed by the caller. */
const first = <R extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
  owner(async (c) => {
    const row = (await c.query<R>(text, params)).rows[0];
    if (row === undefined) throw new Error(`no row: ${text}`);
    return row;
  });

const script = resolve(import.meta.dirname, "../ops/account-lock.sh");
const run = (args: string[], env: Record<string, string | undefined> = {}) => {
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, MIGRATION_DATABASE_URL: urlFor(dbName), ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

const ids = {} as Record<"A" | "B" | "X" | "W1" | "W2", string>;
const LABEL = "ops:on-call";
const REASON = "abuse report 4711, internal note";
const switchRows = async () =>
  Number((await first<{ n: string }>("select count(*) as n from kill_switches")).n);
/** Switch rows of tenants A and B: the script must never add one. */
const otherTenantRows = async () =>
  (
    await first<{ n: string }>("select count(*) as n from kill_switches where org_id = any($1)", [
      [ids.A, ids.B],
    ])
  ).n;
const lockedNow = async (k: keyof typeof ids) =>
  (await first<{ l: boolean }>("select org_locked($1::uuid) as l", [ids[k]])).l;
const lockedAll = async (): Promise<Record<string, boolean>> => {
  const out: Record<string, boolean> = {};
  for (const k of Object.keys(ids) as (keyof typeof ids)[]) out[k] = await lockedNow(k);
  return out;
};

describe.skipIf(adminUrl === undefined)("account-lock.sh (real PostgreSQL, two tenants)", () => {
  beforeAll(async () => {
    await on(urlFor("postgres"), async (c) => {
      await c.query(
        `do $$ begin begin create role levyrail_app nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end; end $$`,
      );
      await c.query(`create database ${dbName}`);
    });
    await runMigrations(
      loadMigrateConfig({
        LEVYRAIL_ENV: "production",
        MIGRATION_DATABASE_URL: urlFor(dbName),
        LEVYRAIL_RUNTIME_ROLE: runtimeRole,
        LEVYRAIL_RUNTIME_ROLE_PASSWORD: `rt-${randomBytes(12).toString("hex")}`,
      }),
    );
    const org = async (name: string, kind: string, parent: string | null) =>
      (
        await first<{ id: string }>(
          "insert into organizations (id, name, kind, parent_org_id) values (gen_random_uuid(), $1, $2, $3) returning id",
          [name, kind, parent],
        )
      ).id;
    ids.A = await org("A", "seller", null);
    ids.B = await org("B", "seller", null);
    ids.X = await org("X", "platform", null);
    ids.W1 = await org("W1", "seller", ids.X);
    ids.W2 = await org("W2", "seller", ids.X);
  }, 180_000);
  afterAll(async () => {
    await on(urlFor("postgres"), async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      await c.query(`drop role if exists ${runtimeRole}`);
    });
  });

  it("refuses bad input before it touches the database", async () => {
    const before = await switchRows();
    const bad: [string, string[], Record<string, string | undefined>?][] = [
      ["no arguments", []],
      ["unknown action", ["freeze", ids.X, LABEL, REASON]],
      ["not a uuid", ["lock", "x'; drop table kill_switches; --", LABEL, REASON]],
      ["blank reason", ["lock", ids.X, LABEL, "   "]],
      ["blank label", ["lock", ids.X, "", REASON]],
      ["no owner url", ["lock", ids.X, LABEL, REASON], { MIGRATION_DATABASE_URL: "" }],
    ];
    for (const [name, args, env] of bad) {
      const r = run(args, env);
      expect(r.code, name).toBe(2);
    }
    expect(await switchRows()).toBe(before);
    expect(await lockedAll()).toEqual({ A: false, B: false, X: false, W1: false, W2: false });
  });

  it("an unknown account is refused by the database and nothing is written", async () => {
    const before = await switchRows();
    const r = run(["lock", "00000000-0000-4000-8000-000000000000", LABEL, REASON]);
    expect(r.code).not.toBe(0);
    expect(await switchRows()).toBe(before);
  });

  it("locks the account and its workspaces, and neither tenant A nor B", async () => {
    const r = run(["lock", ids.X, LABEL, REASON]);
    expect(r.code, r.out).toBe(0);
    expect(await lockedAll()).toEqual({ A: false, B: false, X: true, W1: true, W2: true });
    // One line per switch row written, the account's three orgs and no other.
    const lines = r.out.split("\n").filter((l) => l.startsWith("org "));
    expect(lines.map((l) => l.split(" ")[1]).sort()).toEqual([ids.X, ids.W1, ids.W2].sort());
    // The operator's note is for the operator: the script does not echo it.
    expect(r.out).not.toContain(REASON);
    expect(r.out).not.toContain(LABEL);
    expect(r.out).toContain("lock: done.");
  });

  it("a second lock writes nothing and says so", async () => {
    const before = await switchRows();
    const r = run(["lock", ids.X, LABEL, REASON]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("already locked");
    expect(await switchRows()).toBe(before);
  });

  it("unlocks the account and its workspaces, and touches no other tenant", async () => {
    const others = await otherTenantRows();
    const r = run(["unlock", ids.X, LABEL, "cleared"]);
    expect(r.code, r.out).toBe(0);
    expect(await lockedAll()).toEqual({ A: false, B: false, X: false, W1: false, W2: false });
    expect(r.out).toContain("unlock: done.");
    expect(await otherTenantRows()).toBe(others);
    const again = run(["unlock", ids.X, LABEL, "cleared"]);
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain("not locked");
  });

  it("a reason with quotes and SQL is stored as text and breaks nothing", async () => {
    const hostile = 'x\'; drop table kill_switches; -- "y" $$ z';
    const r = run(["lock", ids.W1, LABEL, hostile]);
    expect(r.code, r.out).toBe(0);
    expect(await lockedNow("W1")).toBe(true);
    expect(await lockedNow("X")).toBe(false);
    const stored = (
      await first<{ reason: string }>(
        "select reason from kill_switches where org_id = $1 and actor_kind = 'operator' order by seq desc limit 1",
        [ids.W1],
      )
    ).reason;
    expect(stored).toBe(hostile);
    expect(run(["unlock", ids.W1, LABEL, "cleared"]).code).toBe(0);
    expect(await lockedNow("W1")).toBe(false);
  });
});
