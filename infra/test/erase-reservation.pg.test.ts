// REAL POSTGRES: infra/ops/erase-reservation.sh (ADR-022 §4 "Retention and erasure", §5 item 11).
// `plan_reservations` is global data of people, not of an organisation (ADR-022 §2.7), so the
// two-tenant rule is met with two addresses: erasing one must leave the other untouched. What is proved: a dry
// run by default that changes nothing; `--execute` deletes exactly the rows of that address (all its
// plans) and leaves a second address untouched; the address is normalised as `reserve_plan` stores
// it; the older-than mode deletes only expired rows; the two modes together are refused; bad input
// is refused before the database is touched; no output holds the address or the owner password.
import { spawnSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolve } from "node:path";
import { type FreshPostgres, describePg, freshPostgres } from "../../packages/db/test/pg.js";

const pgx = { current: undefined as FreshPostgres | undefined };
const ownerUrl = () => {
  const u = pgx.current?.adminPool.options.connectionString;
  if (u === undefined) throw new Error("no database");
  return u;
};
const rows = async <R extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
  (await pgx.current?.adminPool.query<R>(text, params))?.rows ?? [];
const script = resolve(import.meta.dirname, "../ops/erase-reservation.sh");
const run = (args: string[], input?: string, env: Record<string, string | undefined> = {}) => {
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, MIGRATION_DATABASE_URL: ownerUrl(), ...env },
    ...(input === undefined ? {} : { input }),
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

const A = "reserve.a@example.test";
const B = "reserve.b@example.test";
const reserve = (email: string, plan: string) =>
  rows("select reserve_plan($1, $2, 3, true, 'plan-reservation-v0')", [email, plan]);
const count = async (email?: string) =>
  Number(
    (
      await rows<{ n: string }>(
        email === undefined
          ? "select count(*)::text as n from plan_reservations"
          : "select count(*)::text as n from plan_reservations where email = $1",
        email === undefined ? [] : [email],
      )
    )[0]?.n,
  );
const reset = async () => {
  await rows("delete from plan_reservations");
  await reserve(A, "plan_1");
  await reserve(A, "plan_2");
  await reserve(B, "plan_1");
};

describePg("erase-reservation.sh (real PostgreSQL)", () => {
  beforeAll(async () => {
    pgx.current = await freshPostgres();
  }, 180_000);
  afterAll(async () => {
    await pgx.current?.close();
  });

  it("a dry run by address counts the rows and changes nothing", async () => {
    await reset();
    const r = run([A]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("would delete 2 reservation row(s).");
    expect(r.out).toContain("dry run: nothing changed.");
    expect(await count()).toBe(3);
  });

  it("--execute deletes exactly the rows of that address and leaves the other address as it was", async () => {
    await reset();
    const before = await rows("select * from plan_reservations where email = $1 order by plan", [
      B,
    ]);
    const r = run([A, "--execute"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("deleted 2 reservation row(s).");
    expect(await count(A)).toBe(0);
    expect(
      await rows("select * from plan_reservations where email = $1 order by plan", [B]),
    ).toEqual(before);
    // a second run finds nothing
    expect(run([A, "--execute"]).out).toContain("deleted 0 reservation row(s).");
  });

  it("the address from standard input, in any spelling reserve_plan would have stored, finds the same rows", async () => {
    await reset();
    const r = run(["-", "--execute"], `  ${A.toUpperCase()}  \n`);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("deleted 2 reservation row(s).");
    expect(await count(B)).toBe(1);
  });

  it("an address pasted with a tab, a carriage return, a no-break space or a BOM is found as it was stored", async () => {
    for (const pasted of [
      `${A}\r\n`,
      `\t${A}\t\n`,
      `\u00a0${A}\u00a0\n`,
      `\ufeff${A}\n`,
      `\u3000${A.toUpperCase()}\u2028\n`,
    ]) {
      await reset();
      const r = run(["-", "--execute"], pasted);
      expect(r.code, JSON.stringify(pasted)).toBe(0);
      expect(r.out, JSON.stringify(pasted)).toContain("deleted 2 reservation row(s).");
      expect(await count(B), JSON.stringify(pasted)).toBe(1);
    }
    // a different local part is not found by any of this
    await reset();
    expect(run(["-"], `x.${A}\n`).out).toContain("would delete 0 reservation row(s).");
  });

  it("no output holds the address, the owner password or a statement, on the argument path or on standard input", async () => {
    await reset();
    const outs = [
      run([A]),
      run([A, "--execute"]),
      run([A.toUpperCase()]),
      run(["-"], `${A}\n`),
      run(["-", "--execute"], `${A}\n`),
    ]
      .map((r) => r.out)
      .join("\n");
    expect(outs).not.toContain("@");
    expect(outs).not.toMatch(/postgres:\/\/|password/i);
    expect(outs).toMatch(/erase-reservation: \S+ mode=address run=(dry|execute) result=ok/);
  });

  it("the older-than mode counts and deletes only the expired rows", async () => {
    await reset();
    await rows(
      "update plan_reservations set created_at = now() - interval '12 months 1 day' where email = $1 and plan = 'plan_1'",
      [A],
    );
    await rows(
      "update plan_reservations set created_at = now() - interval '11 months 29 days' where email = $1 and plan = 'plan_2'",
      [A],
    );
    await rows(
      "update plan_reservations set created_at = now() - interval '11 months' where email = $1",
      [B],
    );
    const dry = run(["--older-than-months", "12"]);
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toContain("would delete 1 reservation row(s).");
    expect(await count()).toBe(3);
    const real = run(["--older-than-months", "12", "--execute"]);
    expect(real.out).toContain("deleted 1 reservation row(s).");
    expect(await count()).toBe(2);
    expect(await count(B)).toBe(1);
    expect(
      (await rows<{ plan: string }>("select plan from plan_reservations where email = $1", [A]))[0]
        ?.plan,
    ).toBe("plan_2");
  });

  it("the two modes together, and bad input, are refused before the database is touched", async () => {
    await reset();
    const bad: [string, string[], RegExp][] = [
      ["both modes", [A, "--older-than-months", "12"], /not both/],
      ["no mode", [], /Usage:/],
      ["--execute alone", ["--execute"], /Usage:/],
      ["a zero", ["--older-than-months", "0"], /whole number from 1 to 120/],
      ["over 120", ["--older-than-months", "121"], /whole number from 1 to 120/],
      ["a word", ["--older-than-months", "many"], /whole number from 1 to 120/],
      ["a signed number", ["--older-than-months", "-5"], /whole number from 1 to 120/],
      ["two addresses", [A, B], /Usage:/],
      ["an unknown flag", [A, "--force"], /Usage:/],
      ["--execute twice", [A, "--execute", "--execute"], /Usage:/],
    ];
    for (const [name, args, message] of bad) {
      const r = run(args);
      expect(r.code, name).toBe(2);
      expect(r.out, name).toMatch(message);
    }
    expect(await count()).toBe(3);
    const blank = run(["-"], "   \n");
    expect(blank.code).toBe(2);
    expect(blank.out).toContain("the address is blank");
    const noUrl = run([A], undefined, { MIGRATION_DATABASE_URL: "" });
    expect(noUrl.code).toBe(2);
    expect(noUrl.out).toContain("MIGRATION_DATABASE_URL");
    expect(await count()).toBe(3);
  });

  it("a role that is not the owner but may delete, behind row-level security, fails loudly and deletes nothing", async () => {
    await reset();
    const role = `rr_nonowner_${Math.random().toString(36).slice(2, 8)}`;
    const pass = "nonowner-canary-password-1234567890";
    await rows(`create role ${role} login password '${pass}'`);
    try {
      await rows(`grant select, delete on plan_reservations to ${role}`);
      const u = new URL(ownerUrl());
      u.username = role;
      u.password = pass;
      for (const args of [
        [A, "--execute"],
        ["--older-than-months", "1", "--execute"],
      ]) {
        const r = run(args, undefined, { MIGRATION_DATABASE_URL: u.toString() });
        expect(r.code, r.out).toBe(1);
        expect(r.out).toContain("erase-reservation: failed");
        expect(r.out).not.toContain("canary");
        expect(r.out).not.toContain("deleted");
      }
      expect(await count()).toBe(3);
    } finally {
      await rows(`revoke all on plan_reservations from ${role}`);
      await rows(`drop role ${role}`);
    }
  });

  it("a database that refuses (bad password) fails with one fixed line and deletes nothing", async () => {
    await reset();
    const u = new URL(ownerUrl());
    u.password = "wrong-canary-password";
    const r = run([A, "--execute"], undefined, { MIGRATION_DATABASE_URL: u.toString() });
    expect(r.code).toBe(1);
    expect(r.out).toContain("erase-reservation: failed");
    expect(r.out).not.toContain("canary");
    expect(r.out).not.toContain("@");
    expect(await count()).toBe(3);
  });
});
