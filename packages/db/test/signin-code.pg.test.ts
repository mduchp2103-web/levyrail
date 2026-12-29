// REAL POSTGRES: migration 0166 (ADR-005b §2.1, §2.2, §4, §5): the six-digit sign-in code next to
// the magic link. The API computes the code HMAC and the address HMAC; here a test key stands in
// for the one it derives. Two people with two orgs in every case: one address' code, tries and
// daily count never touch the other's.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ACCOUNT_LOCKED,
  AUTH_ROLE_FUNCTIONS,
  type Db,
  SIGNUP_THROTTLED,
  type SignedIn,
  createMagicLink,
  signInWithMagicLink,
  verifySignInCode,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hex(randomBytes(16).toString("hex"));
const KEY = randomBytes(32);
const IP = hex("ip");
const codeHmac = (email: string, code: string, key: Uint8Array = KEY) =>
  createHmac("sha256", key).update(Buffer.concat([Buffer.from(email), Buffer.from([0]), Buffer.from(code)])).digest(); // prettier-ignore
const addressHmac = (email: string) => createHmac("sha256", KEY).update(email).digest("hex");
const newCode = () => String(randomBytes(4).readUInt32BE() % 1_000_000).padStart(6, "0");
const wrongOf = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
let n = 0;
/** Two fresh addresses: the person under test and the other one. */
const pair = (tag: string) => {
  n += 1;
  return [`${tag}-${n}-ann@example.com`, `${tag}-${n}-bob@example.com`] as const;
};

describePg("the sign-in code (0166, real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;

  /** Requests an e-mail for the address: returns the token hash and the code, or null if throttled. */
  const request = async (email: string) => {
    const code = newCode();
    const tokenHash = fresh();
    const ok = await createMagicLink(auth, {
      email,
      tokenHash,
      ipHmac: IP,
      ttlSeconds: 900,
      maxLive: 10,
      codeHmac: codeHmac(email, code),
    });
    return ok ? { tokenHash, code } : null;
  };
  const session = {
    ipHmac: IP,
    sessionTtlSeconds: 3600,
    signupsPerIpDay: 1000,
    budgetLimitMicros: 1_000_000n,
    budgetCurrency: "USD",
  };
  const verify = (email: string, code: string, over: { key?: Uint8Array; signups?: number } = {}) =>
    verifySignInCode(auth, {
      ...session,
      email,
      codeHmac: codeHmac(email, code, over.key),
      addressHmac: addressHmac(email),
      sessionSecretHash: fresh(),
      signupsPerIpDay: over.signups ?? 1000,
    });
  const link = (tokenHash: string) =>
    signInWithMagicLink(auth, { ...session, tokenHash, sessionSecretHash: fresh() });
  const token = async (tokenHash: string) =>
    (
      await queryRows<{ live: boolean; attempts: number; consumed: boolean }>(
        pgx.admin,
        sql`select code_hmac is not null as live, code_attempts as attempts,
                   consumed_at is not null as consumed
            from magic_link_tokens where token_hash = ${tokenHash}`,
      )
    )[0];
  const wrongToday = async (email: string) =>
    (
      await queryRows<{ wrong: number }>(
        pgx.admin,
        sql`select wrong from sign_in_code_wrong where address_hmac = ${addressHmac(email)}`,
      )
    )[0]?.wrong ?? 0;
  const count = async (what: ReturnType<typeof sql>) =>
    (await queryRows<{ n: number }>(pgx.admin, sql`select count(*)::int as n from ${what}`))[0]?.n;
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
  /** Signs in a new person by code and returns the session. */
  const enrol = async (email: string): Promise<SignedIn> => {
    const r = await request(email);
    const s = r && (await verify(email, r.code));
    if (!s) throw new Error(`no sign-in for ${email}`);
    return s;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 25 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("§5 1, 8: the code signs in its own person, in that person's org; a new person is provisioned once", async () => {
    const [ann, bob] = pair("right");
    const a = await enrol(ann);
    const b = await enrol(bob);
    expect([a.created, b.created]).toEqual([true, true]);
    expect(a.orgId).not.toBe(b.orgId);
    const owner = async (s: SignedIn) =>
      (
        await queryRows<{ email: string; org: string }>(
          pgx.admin,
          sql`select p.email, s.org_id::text as org from sessions s join people p on p.id = s.person_id
              where s.id = ${s.sessionId}`,
        )
      )[0];
    expect(await owner(a)).toEqual({ email: ann, org: a.orgId });
    expect(await owner(b)).toEqual({ email: bob, org: b.orgId });
    // Signed in again: the same person and org, nothing new provisioned.
    const again = await enrol(ann);
    expect([again.created, again.orgId, again.personId]).toEqual([false, a.orgId, a.personId]);
    expect(await count(sql`people where email in (${ann}, ${bob})`)).toBe(2);
    // Ann's code under Bob's address, and Bob's under Ann's: no session, and no session in the
    // other org.
    const ra = await request(ann);
    const rb = await request(bob);
    if (!ra || !rb) throw new Error("throttled");
    const sessions = await count(sql`sessions`);
    expect(await verify(bob, ra.code)).toBeNull();
    expect(await verify(ann, rb.code)).toBeNull();
    expect(await count(sql`sessions`)).toBe(sessions);
  });

  it("§5 2: a code works once; then the link of its token is dead; a code whose link was used is dead", async () => {
    const [ann, bob] = pair("once");
    const r = await request(ann);
    const other = await request(bob);
    if (!r || !other) throw new Error("throttled");
    expect(await verify(ann, r.code)).not.toBeNull();
    expect(await verify(ann, r.code)).toBeNull();
    expect(await link(r.tokenHash)).toBeNull();
    expect(await link(other.tokenHash)).not.toBeNull();
    expect(await verify(bob, other.code)).toBeNull();
    expect(await token(other.tokenHash)).toMatchObject({ live: true, consumed: true });
  });

  it("§5 3: five wrong codes void the code; the sixth, even right, is refused; the link works", async () => {
    const [ann, bob] = pair("five");
    const r = await request(ann);
    const other = await request(bob);
    if (!r || !other) throw new Error("throttled");
    for (let i = 1; i <= 5; i++) {
      expect(await verify(ann, wrongOf(r.code))).toBeNull();
      expect(await token(r.tokenHash)).toMatchObject({ attempts: i, live: i < 5, consumed: false });
    }
    expect(await verify(ann, r.code)).toBeNull();
    expect(await token(r.tokenHash)).toMatchObject({ attempts: 5, live: false, consumed: false });
    expect(await wrongToday(ann)).toBe(5);
    expect(await link(r.tokenHash)).not.toBeNull();
    // Bob's code was not touched.
    expect(await token(other.tokenHash)).toMatchObject({ attempts: 0, live: true });
    expect(await wrongToday(bob)).toBe(0);
    expect(await verify(bob, other.code)).not.toBeNull();
  });

  it("§5 4 (database part): unknown address, expired code, wrong code: the same empty answer; no count without a code", async () => {
    const [ann, bob] = pair("same");
    const r = await request(ann);
    if (!r) throw new Error("throttled");
    expect(await verify(bob, r.code)).toBeNull();
    expect(await wrongToday(bob)).toBe(0);
    expect(await verify(ann, wrongOf(r.code))).toBeNull();
    await pgx.admin.execute(
      sql`update magic_link_tokens set created_at = created_at - interval '20 minutes',
            expires_at = expires_at - interval '20 minutes' where token_hash = ${r.tokenHash}`,
    );
    expect(await verify(ann, r.code)).toBeNull();
    expect(await token(r.tokenHash)).toMatchObject({ attempts: 1, live: true, consumed: false });
    expect(await wrongToday(ann)).toBe(1);
  });

  it("§5 5: a new request voids the earlier code and leaves the earlier link working", async () => {
    const [ann, bob] = pair("new");
    const first = await request(ann);
    const other = await request(bob);
    const second = await request(ann);
    if (!first || !second || !other) throw new Error("throttled");
    expect(await token(first.tokenHash)).toMatchObject({ live: false, attempts: 0 });
    expect(await verify(ann, first.code)).toBeNull();
    expect(await token(other.tokenHash)).toMatchObject({ live: true });
    expect(await verify(ann, second.code)).not.toBeNull();
    expect(await link(first.tokenHash)).not.toBeNull();
    expect(await verify(bob, other.code)).not.toBeNull();
    // A request through the older five-argument form (the API before the code) voids it too.
    const third = await request(bob);
    if (!third) throw new Error("throttled");
    expect(
      await createMagicLink(auth, {
        email: bob,
        tokenHash: fresh(),
        ipHmac: IP,
        ttlSeconds: 900,
        maxLive: 10,
      }),
    ).toBe(true);
    expect(await verify(bob, third.code)).toBeNull();
  });

  it("§5 13: a request throttled per address inserts nothing and voids nothing", async () => {
    const [ann, bob] = pair("throttled");
    const made = [await request(ann), await request(ann), await request(ann)];
    const last = made[2];
    if (!last) throw new Error("throttled too early");
    const rows = await count(sql`magic_link_tokens where email = ${ann}`);
    expect(await request(ann)).toBeNull();
    expect(await count(sql`magic_link_tokens where email = ${ann}`)).toBe(rows);
    expect(await token(last.tokenHash)).toMatchObject({ live: true });
    expect(await verify(ann, last.code)).not.toBeNull();
    const b = await request(bob);
    expect(b && (await verify(bob, b.code))).not.toBeNull();
  });

  it("§5 7: concurrent correct calls give exactly one session", async () => {
    const [ann, bob] = pair("race");
    const r = await request(ann);
    const other = await request(bob);
    if (!r || !other) throw new Error("throttled");
    const sessions = await count(sql`sessions`);
    const all = await Promise.all(Array.from({ length: 10 }, () => verify(ann, r.code)));
    expect(all.filter((s) => s !== null)).toHaveLength(1);
    expect(await count(sql`sessions`)).toBe((sessions ?? 0) + 1);
    expect(await count(sql`people where email = ${ann}`)).toBe(1);
    expect(await wrongToday(ann)).toBe(0);
    expect(await verify(bob, other.code)).not.toBeNull();
  });

  it("§5 11: twenty parallel wrong guesses: five counted, the code voided, none after", async () => {
    const [ann, bob] = pair("guess");
    const r = await request(ann);
    const other = await request(bob);
    if (!r || !other) throw new Error("throttled");
    const guesses = Array.from({ length: 20 }, (_, i) =>
      String((Number(r.code) + 1 + i) % 1_000_000).padStart(6, "0"),
    );
    expect(await Promise.all(guesses.map((g) => verify(ann, g)))).toEqual(guesses.map(() => null));
    expect(await token(r.tokenHash)).toMatchObject({ attempts: 5, live: false, consumed: false });
    expect(await wrongToday(ann)).toBe(5);
    expect(await verify(ann, r.code)).toBeNull();
    expect(await token(other.tokenHash)).toMatchObject({ attempts: 0, live: true });
  });

  it("§5 12: a void racing a verify has one outcome, never a session from a voided code", async () => {
    const [ann, bob] = pair("void");
    const sessionsOf = (email: string) =>
      count(sql`sessions s join people p on p.id = s.person_id where p.email = ${email}`);
    // The void first: the new request's transaction holds the old row; the verify waits, then
    // finds no code.
    const old = await request(ann);
    if (!old) throw new Error("throttled");
    const c = await authPool.connect();
    try {
      await c.query("begin");
      await c.query("select create_magic_link($1, $2, $3, interval '15 minutes', 10, $4)", [
        ann, fresh(), IP, codeHmac(ann, newCode()),
      ]); // prettier-ignore
      const pending = verify(ann, old.code);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await c.query("commit");
      expect(await pending).toBeNull();
    } finally {
      c.release();
    }
    expect(await sessionsOf(ann)).toBe(0);
    expect(await token(old.tokenHash)).toMatchObject({ live: false, consumed: false, attempts: 0 });
    // The verify first: it holds the row; the request waits, then finds the code already used.
    const mine = await request(bob);
    if (!mine) throw new Error("throttled");
    const v = await authPool.connect();
    try {
      await v.query("begin");
      const won = await v.query(
        "select session_id from verify_sign_in_code($1, $2, $3, $4, $5, interval '1 hour', 1000, 1000000, 'USD')",
        [bob, codeHmac(bob, mine.code), addressHmac(bob), fresh(), IP],
      );
      expect(won.rows).toHaveLength(1);
      const next = request(bob);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await v.query("commit");
      expect(await next).not.toBeNull();
    } finally {
      v.release();
    }
    expect(await sessionsOf(bob)).toBe(1);
    expect(await token(mine.tokenHash)).toMatchObject({ live: false, consumed: true });
  });

  it("§5 8, 14: a locked account and a throttled sign-up raise as for the link, write nothing, keep the code", async () => {
    const [ann, bob] = pair("lock");
    const a = await enrol(ann);
    await enrol(bob);
    const account = (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`select parent_org_id::text as id from organizations where id = ${a.orgId}::uuid`,
      )
    )[0]?.id;
    await pgx.admin.execute(sql`select lock_account(${account}::uuid, 'ops:on-call', 'review 1')`);
    const r = await request(ann);
    const other = await request(bob);
    if (!r || !other) throw new Error("throttled");
    const sessions = await count(sql`sessions`);
    expect(await sqlstate(verify(ann, r.code))).toBe(ACCOUNT_LOCKED);
    expect(await count(sql`sessions`)).toBe(sessions);
    expect(await token(r.tokenHash)).toMatchObject({ live: true, attempts: 0, consumed: false });
    expect(await verify(bob, other.code)).not.toBeNull();
    await pgx.admin.execute(
      sql`select unlock_account(${account}::uuid, 'ops:on-call', 'review 1')`,
    );
    expect(await verify(ann, r.code)).not.toBeNull();

    // A new person over the sign-up limit: LRS01, nothing provisioned, the code still works.
    const [carol] = pair("signup");
    const c = await request(carol);
    if (!c) throw new Error("throttled");
    expect(await sqlstate(verify(carol, c.code, { signups: 0 }))).toBe(SIGNUP_THROTTLED);
    expect(await count(sql`people where email = ${carol}`)).toBe(0);
    expect(await token(c.tokenHash)).toMatchObject({ live: true, attempts: 0, consumed: false });
    expect((await verify(carol, c.code))?.created).toBe(true);
  });

  it("§5 15: ten wrong codes a day per address; then even a right code is refused and nothing counts", async () => {
    const [ann, bob] = pair("budget");
    for (let k = 0; k < 2; k++) {
      const r = await request(ann);
      if (!r) throw new Error("throttled");
      for (let i = 0; i < 5; i++) expect(await verify(ann, wrongOf(r.code))).toBeNull();
    }
    expect(await wrongToday(ann)).toBe(10);
    const live = await request(ann);
    const other = await request(bob);
    if (!live || !other) throw new Error("throttled");
    expect(await verify(ann, wrongOf(live.code))).toBeNull();
    expect(await verify(ann, live.code)).toBeNull();
    expect(await token(live.tokenHash)).toMatchObject({ live: true, attempts: 0, consumed: false });
    expect(await wrongToday(ann)).toBe(10);
    // The other address has its own budget; the link of the refused code still works.
    expect(await verify(bob, wrongOf(other.code))).toBeNull();
    expect([await wrongToday(ann), await wrongToday(bob)]).toEqual([10, 1]);
    expect(await verify(bob, other.code)).not.toBeNull();
    expect([await wrongToday(ann), await wrongToday(bob)]).toEqual([10, 1]);
    expect(await link(live.tokenHash)).not.toBeNull();
    // The next UTC day the budget is back; the housekeeping removes the past day's row.
    await pgx.admin.execute(sql`update sign_in_code_wrong set day = day - 1`);
    const next = await request(bob);
    if (!next) throw new Error("throttled");
    expect(
      await count(sql`sign_in_code_wrong where day < (now() at time zone 'UTC')::date`),
    ).toBeGreaterThan(0);
    await pgx.admin.execute(sql`select * from auth_housekeeping()`);
    expect(await count(sql`sign_in_code_wrong where day < (now() at time zone 'UTC')::date`)).toBe(
      0,
    );
    expect(await verify(bob, next.code)).not.toBeNull();
  });

  /** verify_sign_in_code on one connection, with the address HMAC given (not derived). */
  const verifyOn = (c: pg.PoolClient | pg.Pool, email: string, code: string, address: string) =>
    c.query(
      "select session_id from verify_sign_in_code($1, $2, $3, $4, $5, interval '1 hour', 1000, 1000000, 'USD')",
      [email, codeHmac(email, code), address, fresh(), IP],
    );
  const outcome = (p: Promise<pg.QueryResult>) =>
    p.then(
      (r) => `rows:${r.rowCount}`,
      (e: unknown) => `error:${(e as { code?: string }).code ?? "?"}`,
    );

  it("§5 15: two addresses under one budget key at nine wrong: both wrong guesses get the empty answer, the count stops at ten", async () => {
    const [ann, bob] = pair("shared");
    const address = hex(`shared-budget-${n}`);
    await pgx.admin.execute(
      sql`insert into sign_in_code_wrong (address_hmac, day, wrong)
          values (${address}, (now() at time zone 'UTC')::date, 9)`,
    );
    const ra = await request(ann);
    const rb = await request(bob);
    if (!ra || !rb) throw new Error("throttled");
    // Ann's wrong guess holds its transaction open; Bob's, under the same budget key, runs meanwhile.
    const c = await authPool.connect();
    try {
      await c.query("begin");
      expect((await verifyOn(c, ann, wrongOf(ra.code), address)).rowCount).toBe(0);
      const pending = outcome(verifyOn(authPool, bob, wrongOf(rb.code), address));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await c.query("commit");
      expect(await pending).toBe("rows:0");
    } finally {
      c.release();
    }
    expect(
      (
        await queryRows<{ wrong: number }>(
          pgx.admin,
          sql`select wrong from sign_in_code_wrong where address_hmac = ${address}`,
        )
      )[0]?.wrong,
    ).toBe(10);
    expect(await token(ra.tokenHash)).toMatchObject({ attempts: 1, live: true });
    expect(await token(rb.tokenHash)).toMatchObject({ attempts: 0, live: true });
  });

  it("§5 15: while another session holds the address' lock, a verify gives the empty answer within about two seconds and counts nothing", async () => {
    const [ann, bob] = pair("busy");
    const r = await request(ann);
    const other = await request(bob);
    if (!r || !other) throw new Error("throttled");
    const sessions = await count(sql`sessions`);
    const h = await authPool.connect();
    try {
      await h.query("begin");
      // Both possible keys of the address' lock (its address HMAC and its e-mail).
      await h.query(
        "select pg_advisory_xact_lock(hashtextextended('sign_in_code:' || $1, 0)), pg_advisory_xact_lock(hashtextextended('sign_in_code:' || $2, 0))",
        [addressHmac(ann), ann],
      );
      const started = Date.now();
      const late = new Promise<string>((resolve) =>
        setTimeout(() => {
          resolve("timeout");
        }, 3500),
      );
      const answers = await Promise.all(
        [r.code, wrongOf(r.code)].map((code) =>
          Promise.race([outcome(verifyOn(authPool, ann, code, addressHmac(ann))), late]),
        ),
      );
      expect(answers).toEqual(["rows:0", "rows:0"]);
      expect(Date.now() - started).toBeLessThan(3500);
      // Bob's address is not behind Ann's lock.
      expect(await verify(bob, other.code)).not.toBeNull();
    } finally {
      await h.query("rollback");
      h.release();
    }
    expect(await count(sql`sessions`)).toBe((sessions ?? 0) + 1);
    expect(await token(r.tokenHash)).toMatchObject({ attempts: 0, live: true, consumed: false });
    expect(await wrongToday(ann)).toBe(0);
    expect(await verify(ann, r.code)).not.toBeNull();
  }, 15_000);

  it("create_magic_link refuses a code HMAC that is not 32 bytes, and inserts nothing", async () => {
    const [ann, bob] = pair("short");
    for (const bytes of [31, 33, 0]) {
      await expectDbError(
        auth.execute(
          sql`select create_magic_link(${ann}, ${fresh()}, ${IP}, interval '15 minutes', 10,
                ${randomBytes(bytes)}::bytea)`,
        ),
        /create_magic_link: invalid argument/,
      );
    }
    expect(await count(sql`magic_link_tokens where email = ${ann}`)).toBe(0);
    const b = await request(bob);
    expect(b && (await verify(bob, b.code))).not.toBeNull();
  });

  it("a code checked with another key (session secret rotated) counts as wrong", async () => {
    const [ann, bob] = pair("rotate");
    const r = await request(ann);
    const other = await request(bob);
    if (!r || !other) throw new Error("throttled");
    expect(await verify(ann, r.code, { key: randomBytes(32) })).toBeNull();
    expect(await token(r.tokenHash)).toMatchObject({ attempts: 1, live: true });
    expect(await wrongToday(ann)).toBe(1);
    expect(await verify(ann, r.code)).not.toBeNull();
    expect(await verify(bob, other.code)).not.toBeNull();
  });

  it("no row holds the digits or the address in clear; the counter holds only the address HMAC", async () => {
    const [ann, bob] = pair("digits");
    const r = await request(ann);
    const other = await request(bob);
    if (!r || !other) throw new Error("throttled");
    await verify(ann, wrongOf(r.code));
    for (const [email, code] of [
      [ann, r.code],
      [bob, other.code],
    ] as const) {
      // prettier-ignore
      const rows = await queryRows<{ t: string; h: string | null }>(
        pgx.admin,
        sql`select row_to_json(m)::text as t, encode(m.code_hmac, 'hex') as h
            from magic_link_tokens m where m.email = ${email}`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.t).not.toContain(code);
      expect(rows[0]?.h).toBe(codeHmac(email, code).toString("hex"));
    }
    const counter = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select row_to_json(w)::text as t from sign_in_code_wrong w`,
    );
    for (const { t } of counter) {
      for (const s of [ann, bob, r.code, wrongOf(r.code), "@"]) expect(t).not.toContain(s);
    }
    expect(counter.map((x) => x.t).some((t) => t.includes(addressHmac(ann)))).toBe(true);
  });

  it("§5 16: the function is in the auth role's list; no other role can execute it or reach the counter", async () => {
    const sig =
      "public.verify_sign_in_code(text, bytea, text, text, text, interval, integer, numeric, text)";
    expect(AUTH_ROLE_FUNCTIONS).toContain(sig);
    expect(AUTH_ROLE_FUNCTIONS).toContain(
      "public.create_magic_link(text, text, text, interval, integer, bytea)",
    );
    const can = await queryRows<{ r: string; x: boolean }>(
      pgx.admin,
      sql`select r, has_function_privilege(r, ${sig}::regprocedure, 'EXECUTE') as x
          from unnest(array['levyrail_auth', 'levyrail_app', 'levyrail_worker', 'public']) r order by 1`,
    );
    expect(can).toEqual([
      { r: "levyrail_app", x: false },
      { r: "levyrail_auth", x: true },
      { r: "levyrail_worker", x: false },
      { r: "public", x: false },
    ]);
    const [ann] = pair("roles");
    for (const db of [pgx.app, pgx.worker]) {
      await expectDbError(
        db.execute(
          sql`select * from verify_sign_in_code(${ann}, ${codeHmac(ann, "000000")}::bytea, ${addressHmac(ann)},
                ${fresh()}, ${IP}, interval '1 hour', 1000, 1000000, 'USD')`,
        ),
        /permission denied/,
      );
      await expectDbError(db.execute(sql`select * from sign_in_code_wrong`), /permission denied/);
    }
    await expectDbError(auth.execute(sql`select * from sign_in_code_wrong`), /permission denied/);
    const rls = await queryRows<{ on: boolean; policies: number }>(
      pgx.admin,
      sql`select c.relrowsecurity as on, (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
          from pg_class c where c.oid = 'public.sign_in_code_wrong'::regclass`,
    );
    expect(rls).toEqual([{ on: true, policies: 0 }]);
    // A malformed argument is refused before anything is looked at.
    await expectDbError(
      auth.execute(
        sql`select * from verify_sign_in_code(${ann}, '\\x00'::bytea, ${addressHmac(ann)},
              ${fresh()}, ${IP}, interval '1 hour', 1000, 1000000, 'USD')`,
      ),
      /verify_sign_in_code: invalid argument/,
    );
  });
});
