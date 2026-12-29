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

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 3 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    for (const name of ["ann", "bob"] as const) {
      const tokenHash = fresh();
      await createMagicLink(auth, {
        email: `${name}@example.com`,
        tokenHash,
        ipHmac: hash("ip"),
        ttlSeconds: 900,
        maxLive: 3,
      });
      const s = await signInWithMagicLink(auth, {
        tokenHash,
        sessionSecretHash: fresh(),
        ipHmac: hash("ip"),
        sessionTtlSeconds: 3600,
        signupsPerIpDay: 1000,
        budgetLimitMicros: 5_000_000n,
        budgetCurrency: "USD",
      });
      if (s === null) throw new Error("no sign-in");
      who[name] = s;
    }
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("no runtime role reads or writes the tables directly", async () => {
    for (const table of ["person_totp", "person_recovery_codes", "org_two_step_policy"]) {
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
});
