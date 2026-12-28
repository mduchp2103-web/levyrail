// REAL POSTGRES: infra/ops/erase-account.sh on a shared account (R6PD-1, first half).
// erase_account() refuses `refused_shared_account` when another person has a user in the erasure
// set (0068, 0108). The script used to lock the account first, so learning that refusal locked the
// org for every person in it. Now the script checks the set before it locks anything: the refusal
// comes first, in a dry run and in --execute, and no org is locked. A second, unshared account
// stays as it was. The function's own checks after its locks are unchanged.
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
const dbName = `levyrail_eshare_${suffix}`;
const runtimeRole = `levyrail_es_${suffix}`;
const workerLogin = `levyrail_eswk_${suffix}`;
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
const rows = <R extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
  on(urlFor(dbName), async (c) => (await c.query<R>(text, params)).rows);

const script = resolve(import.meta.dirname, "../ops/erase-account.sh");
const run = (args: string[]) => {
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, MIGRATION_DATABASE_URL: urlFor(dbName) },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stderr: r.stderr };
};

const BY = "ops:on-call";
const WHY = "customer request 4712, internal note";

// S: one account org with a workspace, an owner and a second person (the shared case).
// T: one account org with a workspace and its one owner (not shared).
const org = {} as Record<"S" | "Sw" | "T" | "Tw" | "U" | "Uw", string>;
const person = {} as Record<"owner" | "member" | "solo" | "uOwner" | "uMember", string>;

const lockedCount = async () =>
  Number(
    (
      await rows<{ n: string }>(
        "select count(*) filter (where org_locked(g.id))::text as n from organizations g",
      )
    )[0]?.n,
  );
const erased = async (id: string) =>
  (
    await rows<{ e: boolean }>("select deleted_at is not null as e from people where id = $1", [id])
  )[0]?.e;

describe.skipIf(adminUrl === undefined)("erase-account.sh on a shared account (R6PD-1)", () => {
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
        LEVYRAIL_WORKER_RUNTIME_ROLE: workerLogin,
        LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: `wk-${randomBytes(12).toString("hex")}`,
      }),
    );
    const one = async (text: string, params: unknown[]) =>
      ((await rows<{ id: string }>(text, params))[0] as { id: string }).id;
    const newOrg = (name: string, kind: string, parent: string | null) =>
      one(
        "insert into organizations (id, name, kind, parent_org_id) values (gen_random_uuid(), $1, $2, $3) returning id",
        [name, kind, parent],
      );
    const newPerson = (tag: string) =>
      one("insert into people (id, email) values (gen_random_uuid(), $1) returning id", [
        `${tag}-${suffix}@example.test`,
      ]);
    const newUser = (orgId: string, name: string, personId: string) =>
      rows(
        "insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), $1, $2, $3)",
        [orgId, name, personId],
      );
    org.S = await newOrg("account S", "platform", null);
    org.Sw = await newOrg("workspace S", "seller", org.S);
    org.T = await newOrg("account T", "platform", null);
    org.Tw = await newOrg("workspace T", "seller", org.T);
    person.owner = await newPerson("owner-s");
    person.member = await newPerson("member-s");
    person.solo = await newPerson("owner-t");
    await newUser(org.S, "Owner S", person.owner);
    await newUser(org.S, "Member S", person.member);
    await newUser(org.T, "Owner T", person.solo);
    // U: the second person is only in the workspace, a child of the root (the parent branch of the set).
    org.U = await newOrg("account U", "platform", null);
    org.Uw = await newOrg("workspace U", "seller", org.U);
    person.uOwner = await newPerson("owner-u");
    person.uMember = await newPerson("member-u");
    await newUser(org.U, "Owner U", person.uOwner);
    await newUser(org.Uw, "Member U", person.uMember);
  }, 180_000);

  afterAll(async () => {
    await on(urlFor("postgres"), async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      await c.query(`drop role if exists ${runtimeRole}`);
      await c.query(`drop role if exists ${workerLogin}`);
    });
  });

  it("a dry run on a shared, unlocked account answers refused_shared_account, not 'lock it first'", async () => {
    const r = run(["--person", person.owner, "--by", BY, "--reason", WHY]);
    expect(r.code, r.out).toBe(3);
    expect(r.stderr).toContain("refused: refused_shared_account");
    expect(r.stderr).not.toContain("account-lock.sh lock");
    expect(await lockedCount()).toBe(0);
  });

  it("--execute on a shared account refuses before it locks: no org is locked, nobody is erased", async () => {
    for (const p of [person.owner, person.member]) {
      const r = run(["--person", p, "--by", BY, "--reason", WHY, "--execute"]);
      expect(r.code, r.out).toBe(3);
      expect(r.stderr).toContain("refused: refused_shared_account");
    }
    expect(await lockedCount()).toBe(0);
    expect(await erased(person.owner)).toBe(false);
    expect(await erased(person.member)).toBe(false);
  });

  it("a second person only in a child workspace also makes the account shared: refused, nothing locked", async () => {
    const r = run(["--person", person.uOwner, "--by", BY, "--reason", WHY, "--execute"]);
    expect(r.code, r.out).toBe(3);
    expect(r.stderr).toContain("refused: refused_shared_account");
    expect(await lockedCount()).toBe(0);
    expect(await erased(person.uOwner)).toBe(false);
  });

  it("the unshared account is still erased in one step (it is locked first, then erased)", async () => {
    const r = run(["--person", person.solo, "--by", BY, "--reason", WHY, "--execute"]);
    expect(r.code, r.out).toBe(0);
    expect(await erased(person.solo)).toBe(true);
    const locked = await rows<{ id: string }>(
      "select g.id from organizations g where org_locked(g.id) order by g.id",
    );
    expect(locked.map((x) => x.id).sort()).toEqual([org.T, org.Tw].sort());
    expect(await erased(person.owner)).toBe(false);
  });
});
