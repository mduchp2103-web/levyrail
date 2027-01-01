// REAL POSTGRES (ADR-005b §9): a sign-in code is voided only by a new request of the same asker
// (ip_hmac). Two addresses, two askers.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink, signInWithMagicLink, verifySignInCode } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hex(randomBytes(16).toString("hex"));
const KEY = randomBytes(32);
const OWNER = hex("owner ip");
const OTHER = hex("other ip");
const THIRD = hex("third ip");
const codeHmac = (email: string, code: string) =>
  createHmac("sha256", KEY).update(Buffer.concat([Buffer.from(email), Buffer.from([0]), Buffer.from(code)])).digest(); // prettier-ignore
const addressHmac = (email: string) => createHmac("sha256", KEY).update(email).digest("hex");
const newCode = () => String(randomBytes(4).readUInt32BE() % 1_000_000).padStart(6, "0");
const wrongOf = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

describePg("a sign-in code is voided only by its own asker (real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;

  /** A request of one asker: a code of its own, never `not`, or the given one. */
  const request = async (email: string, ipHmac: string, not?: string, given?: string) => {
    let code = given ?? newCode();
    if (code === not) code = wrongOf(code);
    const tokenHash = fresh();
    const ok = await createMagicLink(auth, {
      email,
      tokenHash,
      ipHmac,
      ttlSeconds: 900,
      maxLive: 3,
      codeHmac: codeHmac(email, code),
    });
    if (!ok) throw new Error("throttled");
    return { tokenHash, code };
  };
  const verify = (email: string, code: string) =>
    verifySignInCode(auth, {
      ipHmac: OWNER,
      sessionTtlSeconds: 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 1_000_000n,
      budgetCurrency: "USD",
      email,
      codeHmac: codeHmac(email, code),
      addressHmac: addressHmac(email),
      sessionSecretHash: fresh(),
    });
  const token = async (tokenHash: string) =>
    (
      await queryRows<{ live: boolean; attempts: number }>(
        pgx.admin,
        sql`select code_hmac is not null as live, code_attempts as attempts
            from magic_link_tokens where token_hash = ${tokenHash}`,
      )
    )[0];

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("another asker's request leaves the first code alive, and the first code signs in", async () => {
    const email = "ann-asker@example.com";
    const mine = await request(email, OWNER);
    const theirs = await request(email, OTHER);
    expect((await token(mine.tokenHash))?.live).toBe(true);
    expect((await token(theirs.tokenHash))?.live).toBe(true);
    const s = await verify(email, mine.code);
    expect(s?.personId).toBeTruthy();
    expect((await token(mine.tokenHash))?.live).toBe(false);
    expect((await token(theirs.tokenHash))?.live).toBe(true); // the other code is not taken
  });

  it("the same asker's new request still voids that asker's earlier code", async () => {
    const email = "bob-asker@example.com";
    const first = await request(email, OWNER);
    const second = await request(email, OWNER);
    expect((await token(first.tokenHash))?.live).toBe(false);
    expect(await verify(email, first.code)).toBeNull();
    expect(await verify(email, second.code)).not.toBeNull();
  });

  it("a wrong try counts against every live code of the address, and only of that address", async () => {
    const email = "cat-asker@example.com";
    const other = "dan-asker@example.com";
    const a = await request(email, OWNER);
    const b = await request(email, OTHER);
    const c = await request(other, OWNER);
    let guess = wrongOf(a.code);
    while (guess === b.code) guess = wrongOf(guess);
    expect(await verify(email, guess)).toBeNull();
    expect((await token(a.tokenHash))?.attempts).toBe(1);
    expect((await token(b.tokenHash))?.attempts).toBe(1);
    expect((await token(c.tokenHash))?.attempts).toBe(0);
    // The other code, typed right, still works for the address.
    expect(await verify(email, b.code)).not.toBeNull();
    expect((await token(a.tokenHash))?.live).toBe(true);
  });

  const wrongToday = async (email: string) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select coalesce(sum(wrong), 0)::int as n from sign_in_code_wrong where address_hmac = ${addressHmac(email)}`,
      )
    )[0]?.n;
  const signIn = (tokenHash: string) =>
    signInWithMagicLink(auth, {
      tokenHash,
      ipHmac: OWNER,
      sessionTtlSeconds: 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 1_000_000n,
      budgetCurrency: "USD",
      sessionSecretHash: fresh(),
    });
  /** A code of six digits that is none of these. */
  const miss = (...codes: string[]) => {
    let g = wrongOf(codes[0] ?? "0");
    while (codes.includes(g)) g = wrongOf(g);
    return g;
  };
  /** The same again for two addresses: what happens to one is never seen at the other. */
  const ADDRESSES = ["one", "two"] as const;

  it("(e) five wrong tries void both codes, both links still work, and the day counts five", async () => {
    for (const k of ADDRESSES) {
      const email = `e-${k}@example.com`;
      const a = await request(email, OWNER);
      const b = await request(email, OTHER);
      const guess = miss(a.code, b.code);
      for (let i = 0; i < 3; i++) expect(await verify(email, guess)).toBeNull();
      const late = await request(email, THIRD, guess);
      for (let i = 0; i < 2; i++) expect(await verify(email, guess)).toBeNull();
      expect([await token(a.tokenHash), await token(b.tokenHash)]).toEqual([
        { live: false, attempts: 5 },
        { live: false, attempts: 5 },
      ]);
      expect(await token(late.tokenHash)).toEqual({ live: true, attempts: 2 });
      expect(await wrongToday(email)).toBe(5);
      expect(await signIn(a.tokenHash)).not.toBeNull();
      expect(await signIn(b.tokenHash)).not.toBeNull();
    }
  });

  it("(f) ten wrong codes a day end every attempt for the address, whichever token", async () => {
    const email = "f-one@example.com";
    for (const [i, asker] of [OWNER, OTHER].entries()) {
      const a = await request(email, asker);
      for (let n = 0; n < 5; n++) expect(await verify(email, miss(a.code))).toBeNull();
      expect(await wrongToday(email)).toBe(5 * (i + 1));
    }
    const last = await request(email, THIRD);
    expect(await verify(email, last.code)).toBeNull();
    const other = await request("f-two@example.com", OWNER);
    expect(await verify("f-two@example.com", other.code)).not.toBeNull();
  });

  it("(h) a right code leaves the other asker's code and its count, also after four wrong tries", async () => {
    for (const k of ADDRESSES) {
      const email = `h-${k}@example.com`;
      const b = await request(email, OTHER);
      for (let i = 0; i < 4; i++) expect(await verify(email, miss(b.code))).toBeNull();
      const a = await request(email, OWNER, b.code);
      expect(await verify(email, a.code)).not.toBeNull();
      expect(await token(b.tokenHash)).toEqual({ live: true, attempts: 4 });
    }
  });

  it("(j) two askers at once: both codes are stored, and both used at once make one account", async () => {
    for (const k of ADDRESSES) {
      const email = `j-${k}@example.com`;
      const [a, b] = await Promise.all([request(email, OWNER), request(email, OTHER)]);
      expect(await token(a.tokenHash)).toEqual({ live: true, attempts: 0 });
      expect(await token(b.tokenHash)).toEqual({ live: true, attempts: 0 });
      if (a.code === b.code) continue; // one code then: case (l)
      const got = await Promise.all([verify(email, a.code), verify(email, b.code)]);
      expect(got.filter((s) => s !== null)).toHaveLength(2);
      expect(got.filter((s) => s?.created === true)).toHaveLength(1);
      expect(new Set(got.map((s) => s?.personId)).size).toBe(1);
      expect(new Set(got.map((s) => s?.sessionId)).size).toBe(2);
    }
  });

  it("(k) twenty wrong codes at once beside two live codes: five are counted, and both are void", async () => {
    for (const k of ADDRESSES) {
      const email = `k-${k}@example.com`;
      const a = await request(email, OWNER);
      const b = await request(email, OTHER);
      const guess = miss(a.code, b.code);
      const got = await Promise.all(Array.from({ length: 20 }, () => verify(email, guess)));
      expect(got.every((s) => s === null)).toBe(true);
      expect(await wrongToday(email)).toBe(5);
      expect((await token(a.tokenHash))?.live).toBe(false);
      expect((await token(b.tokenHash))?.live).toBe(false);
    }
  });

  it("(l) two askers' codes with the same digits: one verify uses the newest, and only it", async () => {
    for (const k of ADDRESSES) {
      const email = `l-${k}@example.com`;
      const a = await request(email, OWNER);
      const b = await request(email, OTHER, undefined, a.code);
      expect(await verify(email, a.code)).not.toBeNull();
      expect([(await token(a.tokenHash))?.live, (await token(b.tokenHash))?.live]).toEqual([
        true,
        false,
      ]);
    }
  });

  it("(m) an asker whose earlier code ran out, or whose link was used, can ask again", async () => {
    for (const k of ADDRESSES) {
      const email = `m-${k}@example.com`;
      const a = await request(email, OWNER);
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`update magic_link_tokens set created_at = now() - interval '20 minutes',
          expires_at = now() - interval '5 minutes' where token_hash = ${a.tokenHash}`);
      });
      const b = await request(email, OWNER);
      expect(await verify(email, a.code === b.code ? miss(a.code) : a.code)).toBeNull();
      expect(await signIn(b.tokenHash)).not.toBeNull();
      const c = await request(email, OWNER);
      expect(await verify(email, c.code)).not.toBeNull();
    }
  });

  it("(n) a new request of one asker at the same time as the other asker's verify: both succeed", async () => {
    for (const k of ADDRESSES) {
      const email = `n-${k}@example.com`;
      await request(email, OWNER);
      const b = await request(email, OTHER);
      const [next, s] = await Promise.all([request(email, OWNER, b.code), verify(email, b.code)]);
      expect(s).not.toBeNull();
      expect((await token(next.tokenHash))?.live).toBe(true);
    }
  });

  it("take_sign_in_code, the shared comparison, runs for no runtime role", async () => {
    const rows = await queryRows<{ role: string; can: boolean }>(
      pgx.admin,
      sql`select r.rolname as role,
                 has_function_privilege(r.rolname, 'take_sign_in_code(text, bytea, text)', 'execute') as can
            from pg_roles r where r.rolname like 'levyrail\_%' or r.rolname = 'public' order by 1`,
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.can)).toEqual([]);
  });
});
