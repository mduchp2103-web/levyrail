// REAL POSTGRES: ADR-005 §15 (F13-26). The per-address caps of `create_magic_link` (3 live, 3 an
// hour, 10 a day) are counted among the tokens of the same asker (`ip_hmac`), and an e-mail-wide
// bound (9 live, 9 an hour, 30 a day) stops many askers. People and magic_link_tokens have no
// org_id; "two tenants" here are two e-mail addresses and several askers: one address's
// allowance never depends on another address, and one asker never spends another asker's.
import { createHash, randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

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
});
