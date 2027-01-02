// REAL PostgreSQL, through the script: a person who holds account Y and is an approver in account X's
// client. The list of orgs comes before anything is changed, and has to be confirmed.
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
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, stderr: r.stderr };
};

const WHY = ["--by", "ops:on-call", "--reason", "customer request 4713"];
type Key = "X" | "Xc" | "Y" | "Yc" | "N" | "Nc";
const org = {} as Record<Key, string>;
const person = {} as Record<"x" | "pat" | "guest" | "n" | "stray", string>;
const locked = async () =>
  (await rows<{ id: string }>("select id from organizations where org_locked(id) order by id")).map(
    (r) => r.id,
  );
const names = async () =>
  Object.fromEntries(
    (await rows<{ id: string; name: string }>("select id, name from organizations")).map((r) => [
      r.id,
      r.name,
    ]),
  );
const erased = async (id: string) =>
  (
    await rows<{ e: boolean }>("select deleted_at is not null as e from people where id = $1", [id])
  )[0]?.e;
const codeOf = (out: string) => /--confirm ([0-9a-f]{12})/.exec(out)?.[1] ?? "";

describe.skipIf(adminUrl === undefined)(
  "erase-account.sh for a member of another account (ADR-017a §2.7a)",
  () => {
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
      const hold = (orgId: string, personId: string) =>
        rows("update organizations set holder_person_id = $2 where id = $1", [orgId, personId]);
      for (const [a, c] of [
        ["X", "Xc"],
        ["Y", "Yc"],
        ["N", "Nc"],
      ] as const) {
        org[a] = await newOrg(`account ${a}`, "platform", null);
        org[c] = await newOrg(`client ${c}`, "seller", org[a]);
      }
      for (const p of ["x", "pat", "guest", "n", "stray"] as const) person[p] = await newPerson(p);
      await newUser(org.Xc, "Owner X", person.x);
      await newUser(org.Yc, "Pat", person.pat);
      await newUser(org.Xc, "Pat", person.pat);
      await newUser(org.Xc, "Guest", person.guest);
      await hold(org.X, person.x);
      await hold(org.Y, person.pat);
      // N: nobody is recorded as its holder.
      await newUser(org.Nc, "Owner N", person.n);
      await newUser(org.Nc, "Stray", person.stray);
      // An agent key that Pat made in X's client.
      await rows(`do $$ declare a uuid := gen_random_uuid(); begin
      perform set_config('app.org_id', '${org.Xc}', true);
      perform set_config('levyrail.max_live_keys', '100', true);
      insert into action_agents (id, org_id, name) values (a, '${org.Xc}', 'writer');
      insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, created_by_user_id)
        select gen_random_uuid(), '${org.Xc}', 'lr_test_0123abcd', repeat('a', 64), '{actions:read}', a, u.id
          from users u where u.org_id = '${org.Xc}' and u.person_id = '${person.pat}';
    end $$`);
    }, 180_000);

    afterAll(async () => {
      await on(urlFor("postgres"), async (c) => {
        await c.query(`drop database if exists ${dbName} with (force)`);
        await c.query(`drop role if exists ${runtimeRole}`);
        await c.query(`drop role if exists ${workerLogin}`);
      });
    });

    it("an account with no recorded holder: refused before anything is locked", async () => {
      const r = run(["--person", person.stray, ...WHY, "--execute"]);
      expect(r.code, r.out).toBe(3);
      expect(r.stderr).toContain("refused: refused_no_holder");
      expect(await locked()).toEqual([]);
    });

    it("lists own and joined orgs, needs the code of that list, then erases", async () => {
      const was = await names();
      const list = [
        ...[org.Y, org.Yc].sort().map((o) => `org ${o} own`),
        `org ${org.Xc} joined agent_keys=1`,
      ];
      // Without the code, or with another one: nothing is locked, nothing is changed.
      for (const extra of [[], ["--confirm", "000000000000"]]) {
        const r = run(["--person", person.pat, ...WHY, "--execute", ...extra]);
        expect(r.code, r.out).toBe(2);
        expect(r.stdout.trim().split("\n")).toEqual(list);
        expect(r.stderr).toContain("Nothing was changed.");
        expect(await locked()).toEqual([]);
        expect(await erased(person.pat)).toBe(false);
      }
      await rows("select lock_account($1::uuid, 'ops', 'erasure')", [org.Y]);
      const dry = run(["--person", person.pat, ...WHY]);
      expect(dry.code, dry.out).toBe(0);
      expect(dry.stdout.split("\n").slice(0, 3)).toEqual(list);
      expect(dry.stdout).toMatch(new RegExp(`joined:${org.Xc}:api_keys_revoked\\D+1\\b`));
      expect(await erased(person.pat)).toBe(false);

      const r = run(["--person", person.pat, ...WHY, "--execute", "--confirm", codeOf(dry.stdout)]);
      expect(r.code, r.out).toBe(0);
      expect(await erased(person.pat)).toBe(true);
      expect(await locked()).toEqual([org.Y, org.Yc].sort());
      expect(await names()).toEqual({
        ...was,
        [org.Y]: "Erased account",
        [org.Yc]: "Erased account",
      });
      const users = await rows<{ n: string }>(
        "select display_name as n from users where org_id = $1 order by 1",
        [org.Xc],
      );
      expect(users.map((u) => u.n)).toEqual(["Erased account", "Guest", "Owner X"]);
    });

    it("a person who holds no account: no org to lock, --find-email prints none", async () => {
      const found = run(["--find-email", `guest-${suffix}@example.test`]);
      expect(found.stdout.trim()).toBe(`person=${person.guest} orgs=`);
      const before = await locked();
      const dry = run(["--person", person.guest, ...WHY]);
      expect(dry.code, dry.out).toBe(0);
      const r = run([
        "--person",
        person.guest,
        ...WHY,
        "--execute",
        "--confirm",
        codeOf(dry.stdout),
      ]);
      expect(r.code, r.out).toBe(0);
      expect(await erased(person.guest)).toBe(true);
      expect(await locked()).toEqual(before);
    });
  },
);
