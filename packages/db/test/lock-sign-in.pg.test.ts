// REAL POSTGRES: migration 0043 (issue #516, #191 point 9; ADR-005 §2.1, §2.4;
// docs/lev-012/spec.md §5.3): a locked account gets no session, and a key or session lookup says
// `locked`. Every account is its own tenant (an account org and its workspace); two accounts.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ACCOUNT_LOCKED,
  type Db,
  type SignedIn,
  createApiKey,
  createMagicLink,
  resolveSession,
  signInWithMagicLink,
  verifyApiKey,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const pepper = "test-pepper-test-pepper-test-pepper-0123";

describePg("the account lock at sign-in and at credential lookup (0043, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let auth: Db;
  let authPool: pg.Pool;
  const who = {} as Record<
    "ann" | "bob",
    { email: string; s: SignedIn; secret: string; key: string }
  >;

  const link = async (email: string) => {
    const tokenHash = fresh();
    expect(
      await createMagicLink(auth, {
        email,
        tokenHash,
        ipHmac: hash("ip"),
        ttlSeconds: 900,
        maxLive: 3,
      }),
    ).toBe(true);
    return tokenHash;
  };
  const signIn = (tokenHash: string, sessionSecretHash = fresh()) =>
    signInWithMagicLink(auth, {
      tokenHash,
      sessionSecretHash,
      ipHmac: hash("ip"),
      sessionTtlSeconds: 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: 5_000_000n,
      budgetCurrency: "USD",
    });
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
  const count = async (what: ReturnType<typeof sql>) =>
    (await queryRows<{ n: number }>(pgx.admin, sql`select count(*)::int as n from ${what}`))[0]?.n;
  /** The account org of a workspace: what the operator locks. */
  const accountOf = async (org: string) =>
    (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`select parent_org_id as id from organizations where id = ${org}::uuid`,
      )
    )[0]?.id ?? "";
  const setLock = async (fn: "lock_account" | "unlock_account", org: string) =>
    queryRows(
      pgx.admin,
      sql`select id from ${sql.identifier(fn)}(${await accountOf(org)}::uuid, 'ops:on-call', 'review 4711')`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    for (const name of ["ann", "bob"] as const) {
      const email = `${name}@example.com`;
      const secret = fresh();
      const s = await signIn(await link(email), secret);
      if (s === null) throw new Error("no sign-in");
      const k = await withOrg(app, s.orgId, (tx) =>
        createApiKey(tx, s.orgId, ["actions:read"], { pepper }),
      );
      who[name] = { email, s, secret, key: k.key };
    }
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("before any lock: neither tenant's key or session says locked", async () => {
    for (const p of [who.ann, who.bob]) {
      expect(await verifyApiKey(app, p.key, { pepper })).not.toHaveProperty("locked");
      const session = await resolveSession(app, p.s.sessionId, p.secret);
      expect(session?.active).toBe(true);
      expect(session).not.toHaveProperty("locked");
    }
  });

  it("a locked person's valid token gives LRS02, no session and no event, and is not consumed; the other tenant signs in", async () => {
    expect(await setLock("lock_account", who.ann.s.orgId)).toHaveLength(2); // account + workspace
    const token = await link(who.ann.email);
    const sessions = await count(sql`sessions`);
    const signedIn = await count(sql`auth_events where kind = 'signed_in'`);
    const lastSignIn = async () =>
      (
        await queryRows<{ t: string | null }>(
          pgx.admin,
          sql`select last_sign_in_at::text as t from people where email = ${who.ann.email}`,
        )
      )[0]?.t;
    const before = await lastSignIn();

    expect(await sqlstate(signIn(token))).toBe(ACCOUNT_LOCKED);
    expect(await sqlstate(signIn(token))).toBe(ACCOUNT_LOCKED); // still LRS02: not "used"
    expect(await count(sql`sessions`)).toBe(sessions);
    expect(await count(sql`auth_events where kind = 'signed_in'`)).toBe(signedIn);
    expect(await lastSignIn()).toBe(before);
    expect(
      await count(sql`magic_link_tokens where token_hash = ${token} and consumed_at is null`),
    ).toBe(1);

    // Bob, another account, signs in meanwhile; and a NEW address still gets an account.
    expect((await signIn(await link(who.bob.email)))?.orgId).toBe(who.bob.s.orgId);
    expect((await signIn(await link("carol@example.com")))?.created).toBe(true);

    // After the unlock the SAME token works, once.
    expect(await setLock("unlock_account", who.ann.s.orgId)).toHaveLength(2);
    expect((await signIn(token))?.orgId).toBe(who.ann.s.orgId);
    expect(await signIn(token)).toBeNull();
  });

  it("lookup: the locked org's key and session say locked on the next call; the other tenant's never do; unlock clears it", async () => {
    await setLock("lock_account", who.ann.s.orgId);
    const key = await verifyApiKey(app, who.ann.key, { pepper });
    expect([key.orgId, key.locked]).toEqual([who.ann.s.orgId, true]);
    const session = await resolveSession(app, who.ann.s.sessionId, who.ann.secret);
    expect([session?.orgId, session?.active, session?.locked]).toEqual([
      who.ann.s.orgId,
      true,
      true,
    ]);
    // A wrong secret still learns nothing, locked or not.
    expect(await resolveSession(app, who.ann.s.sessionId, fresh())).toBeNull();
    const lockedRaw = (id: string, secretHash: string) =>
      queryRows<{ l: boolean | null }>(
        app,
        sql`select session_locked(${id}::uuid, ${secretHash}) as l`,
      ).then((r) => r[0]?.l);
    expect(await lockedRaw(who.ann.s.sessionId, who.ann.secret)).toBe(true);
    expect(await lockedRaw(who.ann.s.sessionId, fresh())).toBeNull();
    expect(await lockedRaw(who.ann.s.sessionId, who.bob.secret)).toBeNull();
    expect(await lockedRaw(who.bob.s.sessionId, who.bob.secret)).toBe(false);
    // Being inside the other tenant changes nothing: the lookup is by credential.
    expect(
      await withOrg(app, who.bob.s.orgId, (tx) =>
        resolveSession(tx, who.ann.s.sessionId, who.ann.secret),
      ),
    ).toMatchObject({ orgId: who.ann.s.orgId, locked: true });
    await expect(
      verifyApiKey(app, `${who.ann.key.slice(0, -4)}AAAA`, { pepper }),
    ).rejects.toThrow();

    expect(await verifyApiKey(app, who.bob.key, { pepper })).not.toHaveProperty("locked");
    expect(await resolveSession(app, who.bob.s.sessionId, who.bob.secret)).not.toHaveProperty(
      "locked",
    );

    // The customer's own switch is not a lock.
    await withOrg(app, who.bob.s.orgId, (tx) =>
      tx.execute(
        sql`select * from set_kill_switch('org', null, 'on', ${who.bob.s.userId}::uuid, 'own stop')`,
      ),
    );
    expect(await verifyApiKey(app, who.bob.key, { pepper })).not.toHaveProperty("locked");

    await setLock("unlock_account", who.ann.s.orgId);
    expect(await verifyApiKey(app, who.ann.key, { pepper })).not.toHaveProperty("locked");
    expect(await resolveSession(app, who.ann.s.sessionId, who.ann.secret)).not.toHaveProperty(
      "locked",
    );
  });

  it("privileges are as before: the tenant role runs both lookups, the auth role neither, and PUBLIC nothing", async () => {
    const can = async (role: string, fn: string) =>
      (
        await queryRows<{ ok: boolean }>(
          pgx.admin,
          sql`select has_function_privilege(${role}, ${fn}, 'EXECUTE') as ok`,
        )
      )[0]?.ok;
    for (const fn of [
      "find_api_key(text)",
      "resolve_session(uuid, text)",
      "session_locked(uuid, text)",
    ]) {
      expect(await can("levyrail_app", fn)).toBe(true);
      expect(await can("levyrail_auth", fn)).toBe(false);
      expect(await can("public", fn)).toBe(false);
    }
  });
});
