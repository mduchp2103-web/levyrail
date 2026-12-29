// REAL POSTGRES: coordinator 29/12 item 7 (ADR-005b §2.1 line pending): a sign-in code is voided
// only by a new request of the same asker (ip_hmac). Two addresses, two askers.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink, verifySignInCode } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hex(randomBytes(16).toString("hex"));
const KEY = randomBytes(32);
const OWNER = hex("owner ip");
const STRANGER = hex("stranger ip");
const codeHmac = (email: string, code: string) =>
  createHmac("sha256", KEY).update(Buffer.concat([Buffer.from(email), Buffer.from([0]), Buffer.from(code)])).digest(); // prettier-ignore
const addressHmac = (email: string) => createHmac("sha256", KEY).update(email).digest("hex");
const newCode = () => String(randomBytes(4).readUInt32BE() % 1_000_000).padStart(6, "0");
const wrongOf = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

describePg("a sign-in code is voided only by its own asker (real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;

  const request = async (email: string, ipHmac: string) => {
    const code = newCode();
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

  it("a stranger's request leaves the owner's code alive; the owner's code signs in", async () => {
    const email = "ann-asker@example.com";
    const mine = await request(email, OWNER);
    const theirs = await request(email, STRANGER);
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
    const b = await request(email, STRANGER);
    const c = await request(other, OWNER);
    let guess = wrongOf(a.code);
    while (guess === b.code) guess = wrongOf(guess);
    expect(await verify(email, guess)).toBeNull();
    expect((await token(a.tokenHash))?.attempts).toBe(1);
    expect((await token(b.tokenHash))?.attempts).toBe(1);
    expect((await token(c.tokenHash))?.attempts).toBe(0);
    // The stranger's code, typed right, still works for the address.
    expect(await verify(email, b.code)).not.toBeNull();
    expect((await token(a.tokenHash))?.live).toBe(true);
  });

  it("take_sign_in_code, the shared comparison (C15 8179748982), runs for no runtime role", async () => {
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
