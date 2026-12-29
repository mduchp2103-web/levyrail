// REAL POSTGRES, F14-4 (low): the sign-in callback called the provider before it knew a flow
// existed, so an invented state spent a provider call with our client secret. The auth role can now
// ask, read-only, whether a login flow of that provider is live; the consume stays the one that
// decides (ADR-011 §2.2). Unknown, used, expired, another provider's and a connect flow of a tenant
// answer the same `false`. Two tenants' connect flows, two browsers' login flows.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, oauthBeginLogin, oauthLoginFlowLive } from "../src/index.js";
import * as schema from "../src/schema.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const IP = hash("ip-f14-4");

describePg("F14-4: is a login flow live, before the provider call (real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;
  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 4 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const begin = async (provider: "google" | "github") => {
    const state = fresh();
    await oauthBeginLogin(auth, { provider, stateHash: state, ipHmac: IP, ttlSeconds: 600 });
    return state;
  };
  /** A connect flow of a tenant, written as the connect route's function would. */
  const connectFlow = async (name: string) => {
    const org = await createOrg(pgx.admin, name);
    const user = await createUser(pgx.admin, org);
    const state = fresh();
    await queryRows(
      pgx.admin,
      sql`insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at,
                                   org_id, user_id, session_id)
          values (gen_random_uuid(), 'connect', 'notion', ${state}, ${IP}, now(), now() + interval '5 minutes',
                  ${org}::uuid, ${user}::uuid, ${randomUUID()}::uuid)`,
    );
    return state;
  };

  it("live login flows of two browsers: true, each for its own provider only", async () => {
    const g = await begin("google");
    const h = await begin("github");
    expect(await oauthLoginFlowLive(auth, g, "google")).toBe(true);
    expect(await oauthLoginFlowLive(auth, h, "github")).toBe(true);
    expect(await oauthLoginFlowLive(auth, g, "github")).toBe(false);
    expect(await oauthLoginFlowLive(auth, h, "google")).toBe(false);
  });

  it("unknown, used and expired flows, and two tenants' connect flows: false, nothing written", async () => {
    const used = await begin("google");
    await queryRows(
      pgx.admin,
      sql`update oauth_flows set consumed_at = clock_timestamp() where state_hash = ${used}`,
    );
    const expired = await begin("google");
    await queryRows(
      pgx.admin,
      sql`update oauth_flows set created_at = created_at - interval '1 hour',
                                 expires_at = created_at - interval '1 hour' + interval '1 minute'
           where state_hash = ${expired}`,
    );
    const a = await connectFlow("F144A");
    const b = await connectFlow("F144B");
    const before = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) filter (where consumed_at is null)::text as n from oauth_flows`,
    );
    for (const s of [fresh(), used, expired, a, b]) {
      expect(await oauthLoginFlowLive(auth, s, "google")).toBe(false);
    }
    const after = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) filter (where consumed_at is null)::text as n from oauth_flows`,
    );
    expect(after).toEqual(before);
  });

  it("a state that is not a hex SHA-256, or a provider that is not a sign-in one, is refused", async () => {
    await expectDbError(oauthLoginFlowLive(auth, "not-a-hash", "google"), /invalid argument/);
    await expectDbError(
      oauthLoginFlowLive(auth, fresh(), "notion" as "google"),
      /invalid argument/,
    );
  });

  it("the tenant pool cannot call it: only the auth role", async () => {
    await expectDbError(oauthLoginFlowLive(pgx.app, fresh(), "google"), /permission denied/);
  });
});
