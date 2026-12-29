// REAL POSTGRES: the tables and functions of customers' second sign-in step (coordinator 29/12
// item 4; draft, ADR proposal by C2 not yet accepted). Two accounts, two people.
import { createHash, randomBytes } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, type SignedIn, createMagicLink, signInWithMagicLink } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const sealed = () => randomBytes(36);
const nonce = () => randomBytes(12);
const KEK = "kek-0123456789abcdef";
const tenCodes = () => Array.from({ length: 10 }, fresh);

describePg("customers' second sign-in step: tables and functions (real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;
  const who = {} as Record<"ann" | "bob", SignedIn>;

  const asAuth = <T extends Record<string, unknown>>(q: SQL) => queryRows<T>(auth, q);
  const sqlstate = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      for (let x: unknown = e; x instanceof Error; x = x.cause) {
        const code = (x as { code?: unknown }).code;
        if (typeof code === "string") return code;
      }
      return "error";
    }
    return "ok";
  };
  const begin = async (s: SignedIn) =>
    (
      await asAuth<{ id: string }>(
        sql`select two_step_begin(${s.sessionId}::uuid, ${sealed()}, ${nonce()}, ${KEK}) as id`,
      )
    )[0]?.id ?? "";
  const confirm = async (s: SignedIn, totp: string, step: number, codes = tenCodes()) =>
    (
      await asAuth<{ ok: boolean }>(
        sql`select two_step_confirm(${s.sessionId}::uuid, ${totp}::uuid, ${step}::bigint, ${`{${codes.join(",")}}`}::text[]) as ok`,
      )
    )[0]?.ok;
  const claim = async (person: string, totp: string, step: number) =>
    (
      await asAuth<{ ok: boolean }>(
        sql`select two_step_claim(${person}::uuid, ${totp}::uuid, ${step}::bigint) as ok`,
      )
    )[0]?.ok;
  const recover = async (person: string, code: string) =>
    (
      await asAuth<{ ok: boolean }>(
        sql`select two_step_use_recovery(${person}::uuid, ${code}) as ok`,
      )
    )[0]?.ok;

  const signIn = async (email: string, sessionSecretHash = fresh()) => {
    const tokenHash = fresh();
    // The test signs one address in many times: drop its earlier links (the hourly throttle).
    await queryRows(pgx.admin, sql`delete from magic_link_tokens where email = ${email}`);
    await createMagicLink(auth, {
      email,
      tokenHash,
      ipHmac: hash("ip"),
      ttlSeconds: 900,
      maxLive: 3,
    });
    const s = await signInWithMagicLink(auth, {
      tokenHash,
      sessionSecretHash,
      ipHmac: hash("ip"),
      sessionTtlSeconds: 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 5_000_000n,
      budgetCurrency: "USD",
    });
    if (s === null) throw new Error("no sign-in");
    return s;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 3 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    for (const name of ["ann", "bob"] as const) who[name] = await signIn(`${name}@example.com`);
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("no runtime role reads or writes the tables directly", async () => {
    for (const table of [
      "person_totp",
      "person_recovery_codes",
      "org_two_step_policy",
      "two_step_pending",
    ]) {
      expect(await sqlstate(asAuth(sql`select 1 from ${sql.identifier(table)}`))).toBe("42501");
      expect(await sqlstate(queryRows(pgx.app, sql`select 1 from ${sql.identifier(table)}`))).toBe(
        "42501",
      );
    }
  });

  it("set-up is bound to the session's person: another person's session cannot confirm it", async () => {
    const annRow = await begin(who.ann);
    expect(await confirm(who.bob, annRow, 100)).toBe(false);
    expect(await confirm(who.ann, annRow, 100)).toBe(true);
    // Confirmed once only; a second set-up is refused while it lives.
    expect(await confirm(who.ann, annRow, 101)).toBe(false);
    expect(await sqlstate(begin(who.ann))).toBe("23505");
    // Exactly ten distinct recovery codes.
    const rows = await asAuth(sql`select * from two_step_secret(${who.ann.personId}::uuid)`);
    expect(rows).toHaveLength(1);
    const bobRow = await begin(who.bob);
    expect(await sqlstate(confirm(who.bob, bobRow, 5, tenCodes().slice(0, 9)))).toBe("22023");
    const dup = tenCodes();
    dup[9] = dup[0] ?? "";
    expect(await sqlstate(confirm(who.bob, bobRow, 5, dup))).toBe("22023");
  });

  it("a time step is claimed once, only forward, only by its own person", async () => {
    const [row] = await asAuth<{ totp_id: string; last_step: string }>(
      sql`select totp_id, last_step::text from two_step_secret(${who.ann.personId}::uuid)`,
    );
    const annTotp = row?.totp_id ?? "";
    expect(row?.last_step).toBe("100");
    expect(await claim(who.ann.personId, annTotp, 100)).toBe(false); // the confirming code
    expect(await claim(who.bob.personId, annTotp, 102)).toBe(false); // another person
    expect(await claim(who.ann.personId, annTotp, 102)).toBe(true);
    expect(await claim(who.ann.personId, annTotp, 102)).toBe(false); // replay
    expect(await claim(who.ann.personId, annTotp, 101)).toBe(false); // older
    expect(await claim(who.ann.personId, annTotp, 0)).toBe(false);
    // Bob's row is not confirmed yet: nothing to claim.
    const [bob] = await asAuth<{ totp_id: string }>(
      sql`select totp_id from two_step_secret(${who.bob.personId}::uuid, true)`,
    );
    expect(await claim(who.bob.personId, bob?.totp_id ?? "", 9)).toBe(false);
  });

  it("a recovery code works once, for its own person, while its row lives", async () => {
    const bobRow = await begin(who.bob); // replaces Bob's unconfirmed row
    const codes = tenCodes();
    expect(await confirm(who.bob, bobRow, 7, codes)).toBe(true);
    const code = codes[0] ?? "";
    expect(await recover(who.ann.personId, code)).toBe(false);
    expect(await recover(who.bob.personId, code)).toBe(true);
    expect(await recover(who.bob.personId, code)).toBe(false);
    // Removed with the row: the other codes die.
    expect(
      (
        await asAuth<{ ok: boolean }>(sql`select two_step_remove(${who.bob.sessionId}::uuid) as ok`)
      )[0]?.ok,
    ).toBe(true);
    expect(await recover(who.bob.personId, codes[1] ?? "")).toBe(false);
    expect(
      await asAuth(sql`select * from two_step_secret(${who.bob.personId}::uuid)`),
    ).toHaveLength(0);
  });

  it("only an owner with a second step of their own requires it, for their own account only", async () => {
    // Bob has no live second step now: he cannot require it.
    expect(
      await sqlstate(asAuth(sql`select two_step_set_required(${who.bob.sessionId}::uuid, true)`)),
    ).toBe("23514");
    await asAuth(sql`select two_step_set_required(${who.ann.sessionId}::uuid, true)`);
    const required = async (org: string) =>
      (await asAuth<{ r: boolean }>(sql`select two_step_required(${org}::uuid) as r`))[0]?.r;
    expect(await required(who.ann.orgId)).toBe(true);
    expect(await required(who.bob.orgId)).toBe(false);
    // While her account requires it, Ann cannot remove her second step.
    expect(await sqlstate(asAuth(sql`select two_step_remove(${who.ann.sessionId}::uuid)`))).toBe(
      "42501",
    );
    await asAuth(sql`select two_step_set_required(${who.ann.sessionId}::uuid, false)`);
    expect(await required(who.ann.orgId)).toBe(false);
  });

  it("a revoked session does nothing", async () => {
    await queryRows(
      pgx.admin,
      sql`update sessions set revoked_at = now() where id = ${who.bob.sessionId}::uuid`,
    );
    expect(await sqlstate(begin(who.bob))).toBe("42501");
    expect(
      await sqlstate(asAuth(sql`select two_step_set_required(${who.bob.sessionId}::uuid, false)`)),
    ).toBe("42501");
  });

  const hold = async (session: string, secret: string) =>
    (
      await asAuth<{ id: string | null }>(
        sql`select two_step_hold(${session}::uuid, ${hash(secret)}) as id`,
      )
    )[0]?.id ?? null;
  const finish = async (
    pending: string,
    secret: string,
    step: number | null,
    recovery: string | null = null,
  ) =>
    (
      await asAuth<{ id: string | null }>(
        sql`select two_step_finish(${pending}::uuid, ${hash(secret)}, ${step}::bigint, ${recovery}::text, ${fresh()}, ${hash("ip")}, interval '1 hour') as id`,
      )
    )[0]?.id ?? null;
  const live = async (session: string) =>
    (
      await queryRows<{ live: boolean }>(
        pgx.admin,
        sql`select revoked_at is null as live from sessions where id = ${session}::uuid`,
      )
    )[0]?.live;
  const ann = () => who.ann;

  it("a first step for a person with a second step makes no session: only a right code does, once", async () => {
    const first = await signIn("ann@example.com");
    const cookie = fresh();
    const pending = await hold(first.sessionId, cookie);
    expect(pending).not.toBeNull();
    expect(await live(first.sessionId)).toBe(false);
    const p = pending ?? "";
    // The pending row names its person only with its own cookie.
    const person = async (c: string) =>
      (
        await asAuth<{ p: string | null }>(
          sql`select two_step_pending_person(${p}::uuid, ${hash(c)}) as p`,
        )
      )[0]?.p ?? null;
    expect(await person(fresh())).toBeNull();
    expect(await person(cookie)).toBe(ann().personId);
    expect(await finish(p, fresh(), 200)).toBeNull(); // wrong cookie: nothing, not counted
    expect(await finish(p, cookie, null)).toBeNull(); // a wrong code, counted
    expect(await finish(p, cookie, 102)).toBeNull(); // an old step, counted
    const session = await finish(p, cookie, 200);
    expect(session).not.toBeNull();
    expect(await live(session ?? "")).toBe(true);
    expect(await finish(p, cookie, 201)).toBeNull(); // used once
    const [row] = await queryRows<{ tries: number }>(
      pgx.admin,
      sql`select tries from two_step_pending where id = ${p}::uuid`,
    );
    expect(row?.tries).toBe(2);
  });

  it("five wrong tries in fifteen minutes end every pending sign-in of the person, even with a right code", async () => {
    const cookie = fresh();
    const p = (await hold((await signIn("ann@example.com")).sessionId, cookie)) ?? "";
    for (let i = 0; i < 5; i++) expect(await finish(p, cookie, null)).toBeNull();
    expect(await finish(p, cookie, 300)).toBeNull();
    // Counted per person: a new first step buys no new tries while the window lasts.
    const cookie2 = fresh();
    const p2 = (await hold((await signIn("ann@example.com")).sessionId, cookie2)) ?? "";
    expect(await finish(p2, cookie2, 300)).toBeNull();
    // The window passes: the step was not spent, and a new pending sign-in may use it.
    await queryRows(
      pgx.admin,
      sql`update two_step_pending set created_at = created_at - interval '16 minutes', expires_at = expires_at - interval '16 minutes' where person_id = ${ann().personId}::uuid`,
    );
    const cookie3 = fresh();
    const p3 = (await hold((await signIn("ann@example.com")).sessionId, cookie3)) ?? "";
    expect(await finish(p3, cookie3, 300)).not.toBeNull();
  });

  it("an expired pending sign-in makes no session", async () => {
    const cookie = fresh();
    const p = (await hold((await signIn("ann@example.com")).sessionId, cookie)) ?? "";
    await queryRows(
      pgx.admin,
      sql`update two_step_pending set created_at = now() - interval '20 minutes', expires_at = now() - interval '11 minutes' where id = ${p}::uuid`,
    );
    expect(await finish(p, cookie, 400)).toBeNull();
  });

  it("a recovery code finishes only its own person's sign-in; a person with no second step is not held", async () => {
    // Bob: no second step, account does not require it: his session stands.
    const bob = await signIn("bob@example.com");
    expect(await hold(bob.sessionId, fresh())).toBeNull();
    expect(await live(bob.sessionId)).toBe(true);
    // Bob sets one up; his code does not finish Ann's sign-in, and finishes his own.
    const row = await begin(bob);
    const codes = tenCodes();
    expect(await confirm(bob, row, 50, codes)).toBe(true);
    const annCookie = fresh();
    const annPending = (await hold((await signIn("ann@example.com")).sessionId, annCookie)) ?? "";
    expect(await finish(annPending, annCookie, null, codes[0] ?? "")).toBeNull();
    const bobCookie = fresh();
    const bobPending = (await hold((await signIn("bob@example.com")).sessionId, bobCookie)) ?? "";
    expect(await sqlstate(finish(bobPending, bobCookie, 51, codes[0] ?? ""))).toBe("22023");
    expect(await finish(bobPending, bobCookie, null, codes[0] ?? "")).not.toBeNull();
  });

  it("only the auth role executes the functions", async () => {
    for (const fn of [
      "two_step_begin(uuid,bytea,bytea,text)",
      "two_step_finish(uuid,text,bigint,text,text,text,interval)",
      "two_step_claim(uuid,uuid,bigint)",
      "two_step_secret(uuid,boolean)",
      "two_step_session(uuid)",
    ]) {
      for (const role of ["levyrail_app", "levyrail_worker", "public"]) {
        const [row] = await queryRows<{ ok: boolean }>(
          pgx.admin,
          sql`select has_function_privilege(${role}, ${fn}, 'execute') as ok`,
        );
        expect(row?.ok, `${role} ${fn}`).toBe(false);
      }
    }
  });

  it("an account's rule never holds a person who has no second step (no lock-out)", async () => {
    const carol = await signIn("carol@example.com");
    await queryRows(
      pgx.admin,
      sql`insert into org_two_step_policy (org_id, required, set_by_user_id, set_at)
          values (${carol.orgId}::uuid, true, ${carol.userId}::uuid, now())`,
    );
    const again = await signIn("carol@example.com");
    expect(await hold(again.sessionId, fresh())).toBeNull();
    expect(await live(again.sessionId)).toBe(true);
    const [r] = await asAuth<{ r: boolean }>(
      sql`select two_step_required(${carol.orgId}::uuid) as r`,
    );
    expect(r?.r).toBe(true);
  });

  it("a session made by a finished pending sign-in can still be deleted (housekeeping, erasure)", async () => {
    const cookie = fresh();
    const p = (await hold((await signIn("ann@example.com")).sessionId, cookie)) ?? "";
    const session = (await finish(p, cookie, 500)) ?? "";
    expect(session).not.toBe("");
    await queryRows(pgx.admin, sql`delete from sessions where id = ${session}::uuid`);
    const [row] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from two_step_pending where id = ${p}::uuid`,
    );
    expect(row?.n).toBe(0);
  });

  it("a set-up begun again never removes a confirmed second step", async () => {
    // Ann's row is confirmed: begin is refused and her row stays.
    expect(await sqlstate(begin(ann()))).toBe("23505");
    expect(await asAuth(sql`select * from two_step_secret(${ann().personId}::uuid)`)).toHaveLength(
      1,
    );
  });
});
