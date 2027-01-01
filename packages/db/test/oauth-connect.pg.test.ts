// REAL POSTGRES: migration 0083 (ADR-011 §2.4 and §2.5; issue #953 item 2: the connect flows of
// Notion, Shopify and Webflow) under role levyrail_app. Every case makes its own two tenants
// (A, B), each with its own site, agent, signed-in user and session.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ConnectFlowProvider,
  type ConnectorProvider,
  type Db,
  type OauthCompleteConnect,
  connectorAccountFor,
  connectorSecretFor,
  oauthBeginConnect,
  oauthCompleteConnect,
  oauthFindConnect,
  revokeConnectorAccount,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));

interface Signed extends DelegatedTenant {
  /** A signed-in user of the tenant (a person), and that user's live session. */
  owner: string;
  person: string;
  session: string;
  ip: string;
}

describePg("OAuth connect flows at the database (0083, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const session = async (org: string, user: string, person: string, ip: string, ttl = "1 hour") => {
    const [r] = await admin<{ id: string }>(
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          select gen_random_uuid(), ${org}::uuid, ${user}::uuid, ${person}::uuid, ${fresh()}, ${ip},
                 t.at, t.at + ${ttl}::interval from (select clock_timestamp() as at) t
          returning id`,
    );
    if (r === undefined) throw new Error("no session");
    return r.id;
  };
  const signed = async (name: string): Promise<Signed> => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const [u] = await admin<{ id: string; person: string }>(
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`${name.toLowerCase()}@example.com`}) returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${t.org}::uuid, ${`${name} owner`}, p.id from p
          returning id, person_id as person`,
    );
    if (u === undefined) throw new Error("no user");
    const ip = hash(`ip:${name}`);
    return {
      ...t,
      owner: u.id,
      person: u.person,
      ip,
      session: await session(t.org, u.id, u.person, ip),
    };
  };
  const pair = async (): Promise<[Signed, Signed]> => {
    const k = String(++n);
    return [await signed(`OcA${k}`), await signed(`OcB${k}`)];
  };
  const sealed = (fill: number) => ({
    keyId: "k1",
    nonce: new Uint8Array(12).fill(fill),
    ciphertext: new Uint8Array(40).fill(fill),
  });
  const begin = async (
    t: Signed,
    provider: ConnectFlowProvider,
    over: {
      org?: string;
      userId?: string;
      sessionId?: string;
      host?: string | null;
      ttlSeconds?: number;
      stateHash?: string;
    } = {},
  ) => {
    const stateHash = over.stateHash ?? fresh();
    const outcome = await oauthBeginConnect(app, over.org ?? t.org, {
      userId: over.userId ?? t.owner,
      sessionId: over.sessionId ?? t.session,
      provider,
      stateHash,
      host: over.host === undefined ? (provider === "shopify" ? "shop-one.myshopify.com" : null) : over.host, // prettier-ignore
      ttlSeconds: over.ttlSeconds ?? 600,
    });
    return { stateHash, outcome };
  };
  const completion = (
    t: Signed,
    stateHash: string,
    provider: ConnectFlowProvider,
    over: Partial<OauthCompleteConnect> = {},
  ): OauthCompleteConnect => ({
    stateHash,
    provider,
    accountId: crypto.randomUUID(),
    orgId: t.org,
    label: "Main",
    host: provider === "shopify" ? "shop-one.myshopify.com" : null,
    sealed: sealed(7),
    ...over,
  });
  const live = (t: Signed, provider: ConnectorProvider) =>
    withOrg(app, t.org, (tx) => connectorAccountFor(tx, t.org, provider));
  const flow = async (stateHash: string) => {
    const [r] = await admin<Record<string, unknown>>(
      sql`select purpose, provider, org_id, user_id, session_id, host, ip_hmac,
                 consumed_at is not null as consumed,
                 extract(epoch from expires_at - created_at)::int as ttl
            from oauth_flows where state_hash = ${stateHash}`,
    );
    return r;
  };
  /** How many accounts and secrets exist, of every org. */
  const stored = async () => {
    const [r] = await admin<{ a: string; s: string }>(
      sql`select (select count(*) from connector_accounts)::text as a,
                 (select count(*) from connector_secrets)::text as s`,
    );
    return [Number(r?.a), Number(r?.s)];
  };

  it("begin stores the flow of the session's org; find reads it without consuming; complete stores the account once", async () => {
    const [a, b] = await pair();
    const fa = await begin(a, "webflow");
    const fb = await begin(b, "shopify", { host: "b-shop.myshopify.com", ttlSeconds: 60 });
    expect([fa.outcome, fb.outcome]).toEqual(["begun", "begun"]);
    expect(await flow(fa.stateHash)).toEqual({
      purpose: "connect",
      provider: "webflow",
      org_id: a.org,
      user_id: a.owner,
      session_id: a.session,
      host: null,
      ip_hmac: a.ip,
      consumed: false,
      ttl: 600,
    });
    expect(await flow(fb.stateHash)).toMatchObject({
      org_id: b.org,
      host: "b-shop.myshopify.com",
      ip_hmac: b.ip,
      ttl: 60,
    });

    // find: the flow's own org and host, twice, by state and provider only.
    expect(await oauthFindConnect(app, fa.stateHash, "webflow")).toEqual({ orgId: a.org, host: null }); // prettier-ignore
    expect(await oauthFindConnect(app, fa.stateHash, "webflow")).toEqual({ orgId: a.org, host: null }); // prettier-ignore
    expect(await oauthFindConnect(app, fb.stateHash, "shopify")).toEqual({
      orgId: b.org,
      host: "b-shop.myshopify.com",
    });
    expect(await oauthFindConnect(app, fa.stateHash, "notion")).toBeNull();
    expect(await oauthFindConnect(app, fresh(), "webflow")).toBeNull();

    const ca = completion(a, fa.stateHash, "webflow");
    expect(await oauthCompleteConnect(app, ca)).toBe("connected");
    expect(await live(a, "webflow")).toMatchObject({
      id: ca.accountId,
      orgId: a.org,
      provider: "webflow",
      label: "Main",
      host: null,
      credentialRef: `connector/${ca.accountId}`,
      createdByUserId: a.owner,
      revokedAt: null,
    });
    const secret = await withOrg(pgx.worker, a.org, (tx) => connectorSecretFor(tx, "webflow"));
    expect(secret?.sealed.keyId).toBe("k1");
    expect(Buffer.from(secret?.sealed.ciphertext ?? []).equals(Buffer.alloc(40, 7))).toBe(true);
    // B has nothing of it, and A's flow is used up: not found, not completed again.
    expect(await live(b, "webflow")).toBeNull();
    expect(await withOrg(pgx.worker, b.org, (tx) => connectorSecretFor(tx, "webflow"))).toBeNull();
    expect((await flow(fa.stateHash))?.consumed).toBe(true);
    expect(await oauthFindConnect(app, fa.stateHash, "webflow")).toBeNull();
    expect(await oauthCompleteConnect(app, completion(a, fa.stateHash, "webflow"))).toBe("flow_invalid"); // prettier-ignore

    const cb = completion(b, fb.stateHash, "shopify", { host: "b-shop.myshopify.com", label: "b-shop.myshopify.com" }); // prettier-ignore
    expect(await oauthCompleteConnect(app, cb)).toBe("connected");
    expect(await live(b, "shopify")).toMatchObject({ id: cb.accountId, host: "b-shop.myshopify.com", createdByUserId: b.owner }); // prettier-ignore
    expect(await live(a, "shopify")).toBeNull();
  });

  it("begin is refused for a session that is not a live session of exactly this user and org, and for a locked org", async () => {
    const [a, b] = await pair();
    const before = Number((await admin<{ n: string }>(sql`select count(*)::text as n from oauth_flows`))[0]?.n); // prettier-ignore
    const refused = async (over: Parameters<typeof begin>[2]) => {
      expect((await begin(a, "notion", over)).outcome).toBe("not_allowed");
    };
    // B's session, B's user, B's org with A's user and session; an unknown session.
    await refused({ sessionId: b.session });
    await refused({ userId: b.owner });
    await refused({ userId: b.owner, sessionId: b.session });
    await refused({ org: b.org });
    await refused({ sessionId: crypto.randomUUID() });
    // A's other user with the owner's session.
    await refused({ userId: a.user });
    // Expired, revoked, a deleted person.
    const old = await session(a.org, a.owner, a.person, a.ip, "1 second");
    await admin(sql`select pg_sleep(1.1)`);
    await refused({ sessionId: old });
    const revoked = await session(a.org, a.owner, a.person, a.ip);
    await admin(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${revoked}::uuid`,
    );
    await refused({ sessionId: revoked });
    expect(Number((await admin<{ n: string }>(sql`select count(*)::text as n from oauth_flows`))[0]?.n)).toBe(before); // prettier-ignore

    // A locked org: a session made after the lock is refused too; B is untouched.
    await admin(sql`select * from set_account_lock(${a.org}::uuid, 'on', 'ops', 'test')`);
    await refused({ sessionId: await session(a.org, a.owner, a.person, a.ip) });
    expect((await begin(b, "notion")).outcome).toBe("begun");
  });

  it("begin checks its arguments: provider, state hash, host per provider, lifetime", async () => {
    const [a] = await pair();
    const bad = (provider: string, over: Parameters<typeof begin>[2]) =>
      expectDbError(begin(a, provider as ConnectFlowProvider, over), /invalid argument/);
    await bad("google", {});
    await bad("stripe", {});
    await bad("notion", { stateHash: "abc" });
    await bad("notion", { host: "shop-one.myshopify.com" });
    await bad("webflow", { host: "example.com" });
    await bad("shopify", { host: null });
    await bad("shopify", { host: "evil.example.com" });
    await bad("shopify", { host: "shop-one.myshopify.com.evil.example" });
    await bad("notion", { ttlSeconds: 0 });
    await bad("notion", { ttlSeconds: 601 });
    // A state starts one flow.
    const f = await begin(a, "notion");
    await expectDbError(begin(a, "notion", { stateHash: f.stateHash }), /oauth_flows_state_hash_unique/); // prettier-ignore
  });

  it("complete: a flow of another provider, an expired flow and a login flow are flow_invalid and change nothing", async () => {
    const [a, b] = await pair();
    const before = await stored();
    const f = await begin(a, "notion");
    expect(await oauthCompleteConnect(app, completion(a, f.stateHash, "webflow"))).toBe("flow_invalid"); // prettier-ignore
    expect(await oauthCompleteConnect(app, completion(b, fresh(), "notion"))).toBe("flow_invalid");
    expect((await flow(f.stateHash))?.consumed).toBe(false);

    const short = await begin(a, "webflow", { ttlSeconds: 1 });
    await admin(sql`select pg_sleep(1.1)`);
    expect(await oauthFindConnect(app, short.stateHash, "webflow")).toBeNull();
    expect(await oauthCompleteConnect(app, completion(a, short.stateHash, "webflow"))).toBe("flow_invalid"); // prettier-ignore

    const login = fresh();
    await admin(
      sql`insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at)
          values (gen_random_uuid(), 'login', 'google', ${login}, ${a.ip}, now(), now() + interval '5 minutes')`,
    );
    // Edited for 0085 (ADR-011b): `google` is now a connect provider, so a login flow of Google is
    // not an invalid argument but simply no connect flow; it is not used up.
    expect(await oauthCompleteConnect(app, completion(a, login, "google", { host: "sc-domain:example.com" }))).toBe("flow_invalid"); // prettier-ignore
    expect((await flow(login))?.consumed).toBe(false);
    await expectDbError(oauthCompleteConnect(app, completion(a, login, "stripe" as ConnectFlowProvider)), /invalid argument/); // prettier-ignore
    expect(await oauthFindConnect(app, login, "google")).toBeNull();
    expect(await stored()).toEqual(before);
    // The untouched flow still works.
    expect(await oauthCompleteConnect(app, completion(a, f.stateHash, "notion"))).toBe("connected");
  });

  it("complete: an account for another org or host than the flow's throws and leaves the flow good", async () => {
    const [a, b] = await pair();
    const f = await begin(a, "shopify");
    const before = await stored();
    // B's callback cannot store A's grant in B, nor under another shop.
    await expectDbError(
      oauthCompleteConnect(app, completion(a, f.stateHash, "shopify", { orgId: b.org })),
      /not for the org and host of the flow/,
    );
    await expectDbError(
      oauthCompleteConnect(app, completion(a, f.stateHash, "shopify", { host: "other.myshopify.com" })), // prettier-ignore
      /not for the org and host of the flow/,
    );
    await expectDbError(
      oauthCompleteConnect(app, completion(a, f.stateHash, "shopify", { host: null })),
      /not for the org and host of the flow/,
    );
    const w = await begin(a, "webflow");
    await expectDbError(
      oauthCompleteConnect(app, completion(a, w.stateHash, "webflow", { host: "shop-one.myshopify.com" })), // prettier-ignore
      /not for the org and host of the flow/,
    );
    expect(await stored()).toEqual(before);
    expect((await flow(f.stateHash))?.consumed).toBe(false);
    expect(await live(b, "shopify")).toBeNull();
    expect(await oauthCompleteConnect(app, completion(a, f.stateHash, "shopify"))).toBe(
      "connected",
    );
  });

  it("complete: not_allowed when the flow's session ended, its person was deleted or the org was locked; the flow is used up", async () => {
    const [a, b] = await pair();
    const ended = async (end: () => Promise<unknown>, t: Signed, sessionId = t.session) => {
      const f = await begin(t, "notion", { sessionId });
      expect(f.outcome).toBe("begun");
      await end();
      expect(await oauthCompleteConnect(app, completion(t, f.stateHash, "notion"))).toBe("not_allowed"); // prettier-ignore
      expect((await flow(f.stateHash))?.consumed).toBe(true);
      expect(await live(t, "notion")).toBeNull();
    };
    const s1 = await session(a.org, a.owner, a.person, a.ip);
    await ended(() => admin(sql`update sessions set revoked_at = clock_timestamp() where id = ${s1}::uuid`), a, s1); // prettier-ignore
    const s2 = await session(a.org, a.owner, a.person, a.ip, "1 second");
    await ended(() => admin(sql`select pg_sleep(1.1)`), a, s2);
    const s3 = await session(a.org, a.owner, a.person, a.ip);
    await ended(() => admin(sql`delete from sessions where id = ${s3}::uuid`), a, s3);
    // A's main session is untouched by all of that.
    const ok = await begin(a, "notion");
    expect(await oauthCompleteConnect(app, completion(a, ok.stateHash, "notion"))).toBe(
      "connected",
    );

    await ended(() => admin(sql`select * from set_account_lock(${b.org}::uuid, 'on', 'ops', 'test')`), b); // prettier-ignore
    const [c, d] = await pair();
    await ended(() => admin(sql`update people set deleted_at = now() where id = ${c.person}::uuid`), c); // prettier-ignore
    const fd = await begin(d, "notion");
    expect(await oauthCompleteConnect(app, completion(d, fd.stateHash, "notion"))).toBe(
      "connected",
    );
  });

  it("complete: connector_exists for a provider already connected, also under a race; a revoked account does not count", async () => {
    const [a, b] = await pair();
    const f1 = await begin(a, "webflow");
    const f2 = await begin(a, "webflow");
    const fb = await begin(b, "webflow");
    const [a0, s0] = await stored();
    const c1 = completion(a, f1.stateHash, "webflow");
    expect(await oauthCompleteConnect(app, c1)).toBe("connected");
    expect(await oauthCompleteConnect(app, completion(a, f2.stateHash, "webflow", { sealed: sealed(9) }))).toBe("connector_exists"); // prettier-ignore
    expect((await flow(f2.stateHash))?.consumed).toBe(true);
    expect((await live(a, "webflow"))?.id).toBe(c1.accountId);
    expect(await stored()).toEqual([Number(a0) + 1, Number(s0) + 1]);
    // B's own connect of the same provider is its own.
    expect(await oauthCompleteConnect(app, completion(b, fb.stateHash, "webflow"))).toBe(
      "connected",
    );

    await revokeConnectorAccount(app, a.org, { userId: a.owner, accountId: c1.accountId });
    const f3 = await begin(a, "webflow");
    expect(await oauthCompleteConnect(app, completion(a, f3.stateHash, "webflow"))).toBe(
      "connected",
    );

    // Eight concurrent callbacks of eight flows of one org and provider: one account.
    const flows = await Promise.all(Array.from({ length: 8 }, () => begin(a, "notion")));
    const outcomes = await Promise.all(
      flows.map((f) => oauthCompleteConnect(app, completion(a, f.stateHash, "notion"))),
    );
    expect(outcomes.filter((o) => o === "connected")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "connector_exists")).toHaveLength(7);
    // Eight concurrent callbacks of ONE flow: one consumes it.
    const one = await begin(b, "notion");
    const same = await Promise.all(
      Array.from({ length: 8 }, () => oauthCompleteConnect(app, completion(b, one.stateHash, "notion"))), // prettier-ignore
    );
    expect(same.filter((o) => o === "connected")).toHaveLength(1);
    expect(same.filter((o) => o === "flow_invalid")).toHaveLength(7);
    expect((await live(a, "notion"))?.id).toBeDefined();
    expect((await live(b, "notion"))?.id).toBeDefined();
    // webflow: A's revoked one, A's new one, B's; notion: one each. Secrets: the four live ones.
    expect(await stored()).toEqual([Number(a0) + 5, Number(s0) + 4]);
  });

  it("privileges: the tenant role reaches oauth_flows only through the three functions; other roles through none", async () => {
    const [a] = await pair();
    await expectDbError(app.execute(sql`select 1 from oauth_flows`), /permission denied/);
    await expectDbError(
      app.execute(
        sql`select oauth_connect_allowed(${a.org}::uuid, ${a.owner}::uuid, ${a.session}::uuid)`,
      ),
      /permission denied/,
    );
    const granted = await admin<{ f: string; r: string }>(
      sql`select p.proname as f, r.rolname as r from pg_proc p
            join pg_roles r on has_function_privilege(r.oid, p.oid, 'execute')
           where p.proname in ('oauth_begin_connect', 'oauth_find_connect', 'oauth_complete_connect', 'oauth_connect_allowed')
             and r.rolname like 'levyrail%' order by 1, 2`,
    );
    expect(granted).toEqual([
      { f: "oauth_begin_connect", r: "levyrail_app" },
      { f: "oauth_begin_connect", r: "levyrail_worker" },
      { f: "oauth_complete_connect", r: "levyrail_app" },
      { f: "oauth_complete_connect", r: "levyrail_worker" },
      { f: "oauth_find_connect", r: "levyrail_app" },
      { f: "oauth_find_connect", r: "levyrail_worker" },
    ]);
    // Without an org in the session nothing begins.
    const r = await queryRows<{ o: string }>(
      app,
      sql`select oauth_begin_connect(${a.owner}::uuid, ${a.session}::uuid, 'notion', ${fresh()}, null, interval '5 minutes') as o`,
    );
    expect(r).toEqual([{ o: "not_allowed" }]);
  });
});
