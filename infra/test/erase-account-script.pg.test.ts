// REAL POSTGRES: infra/ops/erase-account.sh (LEV-010, docs/lev-010/spec-erasure.md §6, §8 item 7).
// The operator's way to erase one customer's account. Three accounts, each one person with a user
// in an account org that has one workspace: A is erased by a dry run and then for real, B must stay
// exactly as it was, C is erased in one step (the script locks it first). The work itself is the
// database function's (packages/db/test/erase-account.pg.test.ts); here only the script is tested.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { runMigrations } from "../../apps/migrate/src/main.js";

const adminUrl = process.env.DATABASE_URL;
if (adminUrl === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");
const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_erase_${suffix}`;
const runtimeRole = `levyrail_er_${suffix}`;
const workerLogin = `levyrail_erwk_${suffix}`;
const WORKER_PASSWORD = `wk-canary-${randomBytes(12).toString("hex")}`;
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
const rows = <R extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
  owner(async (c) => (await c.query<R>(text, params)).rows);

const script = resolve(import.meta.dirname, "../ops/erase-account.sh");
const run = (args: string[], env: Record<string, string | undefined> = {}, input?: string) => {
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, MIGRATION_DATABASE_URL: urlFor(dbName), ...env },
    ...(input === undefined ? {} : { input }),
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, stderr: r.stderr };
};

type Key = "A" | "B" | "C";
const keys: Key[] = ["A", "B", "C"];
const person = {} as Record<Key, string>;
const account = {} as Record<Key, string>;
const workspace = {} as Record<Key, string>;
const email = (k: Key) => `owner-${k.toLowerCase()}-${suffix}@example.test`;
const BY = "ops:on-call";
const WHY = "customer request 4711, internal note";

interface State {
  erased: boolean;
  email: string;
  locked: boolean;
  requests: string;
}
const state = async (k: Key): Promise<State> =>
  (
    await rows<State>(
      `select p.deleted_at is not null as erased, p.email,
            org_locked($2::uuid) and org_locked($3::uuid) as locked,
            (select count(*) from erasure_requests q where q.person_id = p.id)::text as requests
       from people p where p.id = $1`,
      [person[k], account[k], workspace[k]],
    )
  )[0] as State;
const everything = async () => {
  const out = {} as Record<Key, State>;
  for (const k of keys) out[k] = await state(k);
  return out;
};

describe.skipIf(adminUrl === undefined)("erase-account.sh (real PostgreSQL, two tenants)", () => {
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
        LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PASSWORD,
      }),
    );
    const one = async (text: string, params: unknown[]) =>
      ((await rows<{ id: string }>(text, params))[0] as { id: string }).id;
    for (const k of keys) {
      account[k] = await one(
        "insert into organizations (id, name, kind, parent_org_id) values (gen_random_uuid(), $1, 'platform', null) returning id",
        [`account ${k}`],
      );
      workspace[k] = await one(
        "insert into organizations (id, name, kind, parent_org_id) values (gen_random_uuid(), $1, 'seller', $2) returning id",
        [`workspace ${k}`, account[k]],
      );
      person[k] = await one(
        "insert into people (id, email) values (gen_random_uuid(), $1) returning id",
        [email(k)],
      );
      await rows(
        "insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), $1, $2, $3)",
        [account[k], `Owner ${k}`, person[k]],
      );
    }
  }, 180_000);
  afterAll(async () => {
    await on(urlFor("postgres"), async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      await c.query(`drop role if exists ${runtimeRole}`);
      await c.query(`drop role if exists ${workerLogin}`);
    });
  });

  it("refuses bad input before it touches the database", async () => {
    const before = await everything();
    const ok = person.A;
    const bad: [string, string[], Record<string, string | undefined>?][] = [
      ["no arguments", []],
      ["unknown flag", ["--wipe", ok]],
      ["not a uuid", ["--person", "x'; drop table people; --", "--by", BY, "--reason", WHY]],
      ["no operator", ["--person", ok, "--reason", WHY]],
      ["blank reason", ["--person", ok, "--by", BY, "--reason", "   "]],
      ["reason too long", ["--person", ok, "--by", BY, "--reason", "x".repeat(201)]],
      [
        "no owner url",
        ["--person", ok, "--by", BY, "--reason", WHY],
        { MIGRATION_DATABASE_URL: "" },
      ],
      ["find and erase together", ["--find-email", "a@b.test", "--person", ok]],
      ["find with execute", ["--find-email", "a@b.test", "--execute"]],
      ["blank address", ["--find-email", "  "]],
    ];
    for (const [name, args, env] of bad) {
      const r = run(args, env);
      expect(r.code, `${name}: ${r.out}`).toBe(2);
    }
    expect(await everything()).toEqual(before);
  });

  it("--find-email prints the person id and the org ids and nothing else", () => {
    const r = run(["--find-email", email("A").toUpperCase()]);
    expect(r.code, r.out).toBe(0);
    expect(r.stdout.trim()).toBe(`person=${person.A} orgs=${account.A}`);
    expect(r.stderr).toBe("");
    // from standard input, so the address stays out of the process list
    const s = run(["--find-email", "-"], {}, `${email("B")}\n`);
    expect(s.code, s.out).toBe(0);
    expect(s.stdout.trim()).toBe(`person=${person.B} orgs=${account.B}`);
    const none = run(["--find-email", `nobody-${suffix}@example.test`]);
    expect(none.code).toBe(1);
    expect(none.out).not.toContain("nobody");
  });

  it("a dry run on an account that is not locked is refused, and says to lock it first", async () => {
    const before = await everything();
    const r = run(["--person", person.A, "--by", BY, "--reason", WHY]);
    expect(r.code, r.out).toBe(3);
    expect(r.stderr).toContain("refused: account_not_locked");
    expect(r.stderr).toContain("account-lock.sh");
    expect(r.out).not.toContain(email("A"));
    expect(await everything()).toEqual(before);
  });

  it("an unknown person is refused with the function's word and nothing changes", async () => {
    const before = await everything();
    const r = run([
      "--person",
      "00000000-0000-4000-8000-000000000000",
      "--by",
      BY,
      "--reason",
      WHY,
      "--execute",
    ]);
    expect(r.code, r.out).toBe(3);
    expect(r.stderr).toContain("refused: no_such_person");
    expect(await everything()).toEqual(before);
  });

  it("a dry run on a locked account prints the rows per class and changes nothing", async () => {
    await rows("select count(*) from lock_account($1::uuid, 'test', 'test')", [account.A]);
    const before = await everything();
    const r = run(["--person", person.A, "--by", BY, "--reason", WHY]);
    expect(r.code, r.out).toBe(0);
    expect(r.stdout).toContain("dry run: nothing changed.");
    expect(r.stdout).not.toContain("erasure_requests id");
    // lines of "<class> <rows>"
    const lines = r.stdout.split("\n").filter((l) => /^[a-z_]+ \d+$/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    expect(await everything()).toEqual(before);
    expect(before.A.requests).toBe("0");
  });

  it("--execute erases tenant A, writes one request, and tenants B and C stay as they were", async () => {
    const before = await everything();
    const r = run(["--person", person.A, "--by", BY, "--reason", WHY, "--execute"]);
    expect(r.code, r.out).toBe(0);
    expect(r.stdout).toMatch(/erased\. erasure_requests id: [0-9a-f-]{36}/);
    // The operator's note is for the operator: it is on the audit line, not in the customer's data.
    expect(r.stdout).not.toContain(email("A"));
    const after = await everything();
    expect(after.A.erased).toBe(true);
    expect(after.A.email).not.toBe(email("A"));
    expect(after.A.locked).toBe(true);
    expect(after.A.requests).toBe("1");
    expect(after.B).toEqual(before.B);
    expect(after.C).toEqual(before.C);
    const req = (
      await rows<{ requested_by: string; reason: string }>(
        "select requested_by, reason from erasure_requests where person_id = $1",
        [person.A],
      )
    )[0];
    expect(req).toEqual({ requested_by: BY, reason: WHY });
  });

  it("a second --execute on the same person is a no-op: same counts, no second request", async () => {
    const r = run(["--person", person.A, "--by", BY, "--reason", WHY, "--execute"]);
    expect(r.code, r.out).toBe(0);
    expect((await state("A")).requests).toBe("1");
  });

  it("--execute on an unlocked account locks it first, then erases it; the others are untouched", async () => {
    const before = await everything();
    expect(before.C.locked).toBe(false);
    const r = run(["--person", person.C, "--by", BY, "--reason", WHY, "--execute"]);
    expect(r.code, r.out).toBe(0);
    const after = await everything();
    expect(after.C.erased).toBe(true);
    expect(after.C.locked).toBe(true);
    expect(after.C.requests).toBe("1");
    expect(after.B).toEqual(before.B);
    expect(after.B.erased).toBe(false);
    expect(after.B.locked).toBe(false);
  });

  it("a reason with quotes and SQL is stored as text and breaks nothing", async () => {
    // B is the only person left: erase it with a hostile note, then look at what was stored.
    const hostile = 'x\'; drop table people; -- "y" $$ z';
    const r = run(["--person", person.B, "--by", "ops:'q'", "--reason", hostile, "--execute"]);
    expect(r.code, r.out).toBe(0);
    const req = (
      await rows<{ requested_by: string; reason: string }>(
        "select requested_by, reason from erasure_requests where person_id = $1",
        [person.B],
      )
    )[0];
    expect(req).toEqual({ requested_by: "ops:'q'", reason: hostile });
  });

  // The shape sign-up makes (0072): the person's user is in a client org (seller) whose parent is the
  // account org (platform). After 0108 the account org is a root of the erasure set too; the script must
  // print and lock it, or the function refuses with account_not_locked.
  it("a signed-up person: --find-email prints the account org and --execute erases it (0108)", async () => {
    const one = async (text: string, params: unknown[]) =>
      ((await rows<{ id: string }>(text, params))[0] as { id: string }).id;
    const acct = await one(
      "insert into organizations (id, name, kind, parent_org_id) values (gen_random_uuid(), $1, 'platform', null) returning id",
      [`sign-up-d-${suffix}'s account`],
    );
    const client = await one(
      "insert into organizations (id, name, kind, parent_org_id) values (gen_random_uuid(), $1, 'seller', $2) returning id",
      [`client D ${suffix}`, acct],
    );
    const d = await one(
      "insert into people (id, email) values (gen_random_uuid(), $1) returning id",
      [`signup-d-${suffix}@example.test`],
    );
    await rows(
      "insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), $1, 'Owner D', $2)",
      [client, d],
    );
    // a second sign-up (E) in its own account must stay exactly as it was
    const acctE = await one(
      "insert into organizations (id, name, kind, parent_org_id) values (gen_random_uuid(), $1, 'platform', null) returning id",
      [`sign-up-e-${suffix}'s account`],
    );
    const clientE = await one(
      "insert into organizations (id, name, kind, parent_org_id) values (gen_random_uuid(), $1, 'seller', $2) returning id",
      [`client E ${suffix}`, acctE],
    );
    const e = await one(
      "insert into people (id, email) values (gen_random_uuid(), $1) returning id",
      [`signup-e-${suffix}@example.test`],
    );
    await rows(
      "insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), $1, 'Owner E', $2)",
      [clientE, e],
    );

    const found = run(["--find-email", `signup-d-${suffix}@example.test`]);
    expect(found.code, found.out).toBe(0);
    const roots = [acct, client].sort();
    expect(found.stdout.trim()).toBe(`person=${d} orgs=${roots.join(",")}`);

    const r = run(["--person", d, "--by", BY, "--reason", WHY, "--execute"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("erased. erasure_requests id:");
    const names = await rows<{ id: string; name: string }>(
      "select id, name from organizations where id = any($1::uuid[]) order by name",
      [[acct, client, acctE, clientE]],
    );
    const nameOf = (id: string) => names.find((n) => n.id === id)?.name;
    expect(nameOf(acct)).toBe("Erased account");
    expect(nameOf(client)).toBe("Erased account");
    expect(nameOf(acctE)).toBe(`sign-up-e-${suffix}'s account`);
    expect(nameOf(clientE)).toBe(`client E ${suffix}`);
    const erased = async (id: string) =>
      (
        await rows<{ erased: boolean }>(
          "select deleted_at is not null as erased from people where id = $1",
          [id],
        )
      )[0]?.erased;
    expect([await erased(d), await erased(e)]).toEqual([true, false]);
    // the script locked exactly the roots of D (and their children): the other sign-up stays unlocked
    const locked = async (id: string) =>
      (await rows<{ l: boolean }>("select org_locked($1::uuid) as l", [id]))[0]?.l;
    expect([await locked(acct), await locked(client)]).toEqual([true, true]);
    expect([await locked(acctE), await locked(clientE)]).toEqual([false, false]);
  });
});

// No database needed: a stand-in psql records what the script hands it. The owner URL carries the
// password and the customer's address is personal data: neither may be on a command line, where any
// user of the machine can read it with ps.
describe("erase-account.sh keeps the owner password and the address off the command line", () => {
  const dir = mkdtempSync(join(tmpdir(), "erase-stub-"));
  const log = join(dir, "seen");
  const psql = join(dir, "psql");
  writeFileSync(
    psql,
    `#!/usr/bin/env bash
{ printf 'argv=%s\\n' "$*"; printf 'user=%s\\npass=%s\\nhost=%s\\nport=%s\\ndb=%s\\nssl=%s\\nurl=%s\\naddr=%s\\n' \\
  "$PGUSER" "$PGPASSWORD" "$PGHOST" "$PGPORT" "$PGDATABASE" "\${PGSSLMODE-unset}" "\${MIGRATION_DATABASE_URL-unset}" "\${ERASE_ADDRESS-unset}"; } >> ${JSON.stringify(log)}
cat > /dev/null
`,
  );
  chmodSync(psql, 0o755);
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const id = "11111111-1111-4111-8111-111111111111";
  const call = (args: string[], url: string) => {
    writeFileSync(log, "");
    const r = spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH ?? ""}`, MIGRATION_DATABASE_URL: url },
    });
    return { code: r.status, err: r.stderr };
  };
  const seen = () => readFileSync(log, "utf8");
  const url = "postgresql://own%40er:p%2Fw%3Ard%25@db.example.com:6543/app%5Fdb?sslmode=require";

  it("splits the URL into PG* variables and keeps the password off argv", () => {
    const r = call(["--person", id, "--by", "ops:me", "--reason", "why"], url);
    expect(r.code, r.err).toBe(0);
    const out = seen();
    expect(out).toContain("user=own@er\n");
    expect(out).toContain("pass=p/w:rd%\n");
    expect(out).toContain("host=db.example.com\nport=6543\ndb=app_db\nssl=require\n");
    expect(out).toContain("url=unset");
    for (const line of out.split("\n").filter((l) => l.startsWith("argv=")))
      for (const secret of ["p%2Fw", "p/w:rd", "own%40er", "db.example.com", "postgres"])
        expect(line, secret).not.toContain(secret);
  });

  it("without ?sslmode= a remote host gets sslmode=require, this machine keeps the libpq default", () => {
    const args = ["--person", id, "--by", "ops:me", "--reason", "why"];
    const ssl = (u: string) => {
      const r = call(args, u);
      expect(r.code, r.err).toBe(0);
      return /ssl=(.*)\n/.exec(seen())?.[1];
    };
    expect(ssl("postgresql://u:pw@db.example.com:5432/app")).toBe("require");
    expect(ssl("postgresql://u:pw@10.0.0.5/app")).toBe("require");
    expect(ssl("postgresql://u:pw@localhost/app")).toBe("unset");
    expect(ssl("postgresql://u:pw@127.0.0.1:5432/app")).toBe("unset");
    expect(ssl("postgresql://u:pw@[::1]:5432/app")).toBe("unset");
    // what the URL says always wins, remote or not
    expect(ssl("postgresql://u:pw@db.example.com/app?sslmode=verify-full")).toBe("verify-full");
    expect(ssl("postgresql://u:pw@localhost/app?sslmode=disable")).toBe("disable");
  });

  it("passes the address to psql in the environment, never on argv", () => {
    const address = "someone.private@example.test";
    const r = call(["--find-email", address], url);
    // the stand-in prints nothing, so the lookup finds no person
    expect(r.code).toBe(1);
    const out = seen();
    expect(out).toContain(`addr=${address}\n`);
    for (const line of out.split("\n").filter((l) => l.startsWith("argv=")))
      expect(line).not.toContain("someone.private");
    expect(r.err).not.toContain("someone.private");
  });

  it("refuses a URL it cannot split, without echoing it", () => {
    for (const bad of [
      "mysql://u:pw@h/db",
      "postgres://u:secret-pw@h",
      "postgres://u:secret-pw@h/db?options=-c%20x",
      "host=h user=u password=secret-pw",
    ]) {
      const r = call(["--person", id, "--by", "ops:me", "--reason", "why"], bad);
      expect(r.code, bad).toBe(2);
      expect(r.err, bad).not.toContain("secret-pw");
    }
  });
});
