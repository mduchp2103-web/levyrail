// REAL POSTGRES: ADR-005 §15 (F13-26). The per-address caps of `create_magic_link` (3 live, 3 an
// hour, 10 a day) are counted among the tokens of the same asker (`ip_hmac`), and an e-mail-wide
// bound (9 live, 9 an hour, 30 a day) stops many askers. People and magic_link_tokens have no
// org_id; "two tenants" here are two e-mail addresses and several askers: one address's
// allowance never depends on another address, and one asker never spends another asker's.
import { createHash, randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => hex(randomBytes(32).toString("hex"));

describePg("magic link: the asker is counted apart (ADR-005 §15, real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;
  const ask = (email: string, asker: string, maxLive = 3) =>
    createMagicLink(auth, {
      email,
      tokenHash: token(),
      ipHmac: hex(`asker:${asker}`),
      ttlSeconds: 900,
      maxLive,
    });

  /** Earlier tokens, written straight to the table: consumed, `hoursAgo` hours old, one per row. */
  const backdate = async (email: string, asker: string, hoursAgo: number[]) => {
    for (const h of hoursAgo)
      await pgx.admin.execute(sql`
        insert into magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at, consumed_at)
        values (gen_random_uuid(), ${email}, ${token()}, ${hex(`asker:${asker}`)},
                now() - make_interval(hours => ${h}), now() - make_interval(hours => ${h}) + interval '15 minutes',
                now() - make_interval(hours => ${h}) + interval '1 minute')`);
  };
  const liveCodes = async (email: string) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from magic_link_tokens where email = ${email} and code_hmac is not null`,
      )
    )[0]?.n;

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

  it("a stranger's requests do not silence the owner (F13-26), and each address has its own allowance", async () => {
    const stranger = "stranger-1";
    // The stranger asks ten times for A's address: three links, then silent refusals.
    const results: boolean[] = [];
    for (let i = 0; i < 10; i++) results.push(await ask("owner-a@example.com", stranger, 10));
    expect(results.slice(0, 3)).toEqual([true, true, true]);
    expect(results.slice(3)).toEqual(Array<boolean>(7).fill(false));
    // The owner, at another address, still gets a link.
    expect(await ask("owner-a@example.com", "owner-a-phone")).toBe(true);
    // The same stranger's first request for another address (B) is its own allowance.
    expect(await ask("owner-b@example.com", stranger)).toBe(true);
    // And B's owner is not touched by the stranger's tokens either.
    expect(await ask("owner-b@example.com", "owner-b-laptop")).toBe(true);
  });

  it("many askers cannot flood one address: 9 an hour for the address together", async () => {
    const email = "flooded@example.com";
    // Three askers use their whole hour (3 each): 9 tokens in all. maxLive is high so only the
    // hourly caps speak here.
    for (const asker of ["f1", "f2", "f3"])
      for (let i = 0; i < 3; i++) expect(await ask(email, asker, 20)).toBe(true);
    // A fourth asker, with nothing of its own spent, is stopped by the e-mail-wide bound.
    expect(await ask(email, "f4", 20)).toBe(false);
    // Another address is not affected.
    expect(await ask("not-flooded@example.com", "f4", 20)).toBe(true);
  });

  it("the live cap is the asker's too: three live tokens of one asker leave the owner a link", async () => {
    const email = "live@example.com";
    for (let i = 0; i < 3; i++) expect(await ask(email, "live-stranger")).toBe(true);
    expect(await ask(email, "live-stranger")).toBe(false);
    expect(await ask(email, "live-owner")).toBe(true);
  });

  it("the address-wide live bound: 3 x maxLive live tokens across askers stop a fourth asker", async () => {
    const email = "live-bound@example.com";
    for (const asker of ["l1", "l2", "l3"]) expect(await ask(email, asker, 1)).toBe(true);
    // Each asker holds its own single live token; the fourth asker has none, and the address has 3.
    expect(await ask(email, "l4", 1)).toBe(false);
    expect(await ask("other-live-bound@example.com", "l4", 1)).toBe(true);
  });

  it("the day bounds: 30 a day for the address together, 10 a day for one asker", async () => {
    // 30 earlier tokens for one address, 6 from each of five askers, 2 to 20 hours old (outside
    // the hour, inside the day, all consumed): a fresh asker is refused by the address-wide day bound.
    const email = "day-bound@example.com";
    for (const asker of ["d1", "d2", "d3", "d4", "d5"])
      await backdate(email, asker, [2, 5, 8, 11, 14, 20]);
    expect(await ask(email, "d6")).toBe(false);
    // One asker with 10 tokens today (outside the hour) is refused at another address; a fresh
    // asker at that address is not.
    const other = "asker-day@example.com";
    await backdate(other, "d7", [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(await ask(other, "d7")).toBe(false);
    expect(await ask(other, "d8")).toBe(true);
  });

  it("an address-wide refusal leaves the owner's earlier code in place", async () => {
    const email = "code-kept@example.com";
    // Other askers use 8 of the address's 9 an hour.
    for (const asker of ["c1", "c2"])
      for (let i = 0; i < 3; i++) expect(await ask(email, asker, 20)).toBe(true);
    for (let i = 0; i < 2; i++) expect(await ask(email, "c3", 20)).toBe(true);
    // The owner's request, the ninth, carries a code (one code per address, ADR-005b §2.1).
    expect(
      await createMagicLink(auth, {
        email,
        tokenHash: token(),
        ipHmac: hex("asker:code-owner"),
        ttlSeconds: 900,
        maxLive: 20,
        codeHmac: new Uint8Array(randomBytes(32)),
      }),
    ).toBe(true);
    expect(await liveCodes(email)).toBe(1);
    // A tenth asker is refused by the address-wide hour, and the refusal voids nothing.
    expect(await ask(email, "c4", 20)).toBe(false);
    expect(await liveCodes(email)).toBe(1);
  });
});
