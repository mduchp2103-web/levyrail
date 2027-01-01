// REAL POSTGRES: migration 0091 (F2 §6, api-spec §4.15; issue #1123: the Slack install as an
// OAuth flow) under role levyrail_app. Every case makes its own two tenants (A, B), each with its
// own site, agent, signed-in user and session, and two workspace ids nobody else uses.
import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ActionError,
  type Db,
  SlackInstallationInvalid,
  completeSlackInstall,
  oauthBeginConnect,
  oauthBeginSlackInstall,
  oauthCompleteConnect,
  oauthFindConnect,
  oauthFindSlackInstall,
  slackInstallationFor,
  slackInstallationSecretFor,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));

interface Signed extends DelegatedTenant {
  owner: string;
  person: string;
  session: string;
  ip: string;
}

describePg("the Slack install flow (0091, real Postgres)", () => {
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
    return { ...t, owner: u.id, person: u.person, ip, session: await session(t.org, u.id, u.person, ip) }; // prettier-ignore
  };
  const pair = async (): Promise<[Signed, Signed, string, string]> => {
    const k = String(++n);
    return [await signed(`SfA${k}`), await signed(`SfB${k}`), `T1A${k}`, `T1B${k}`];
  };
  const sealed = (fill: number) => ({
    keyId: "k1",
    nonce: new Uint8Array(12).fill(fill),
    ciphertext: new Uint8Array(40).fill(fill),
  });
  const begin = async (
    t: Signed,
    over: { org?: string; userId?: string; sessionId?: string; ttlSeconds?: number; stateHash?: string } = {}, // prettier-ignore
  ) => {
    const stateHash = over.stateHash ?? fresh();
    const outcome = await oauthBeginSlackInstall(app, over.org ?? t.org, {
      userId: over.userId ?? t.owner,
      sessionId: over.sessionId ?? t.session,
      stateHash,
      ttlSeconds: over.ttlSeconds ?? 600,
    });
    return { stateHash, outcome };
  };
  const complete = (stateHash: string, org: string, teamId: string, fill = 1) =>
    completeSlackInstall(app, {
      stateHash,
      id: crypto.randomUUID(),
      orgId: org,
      teamId,
      sealed: sealed(fill),
    });
  const live = (t: Signed) => withOrg(app, t.org, (tx) => slackInstallationFor(tx, t.org));
  const counts = async () =>
    (
      await admin<{ f: string; c: string; i: string; s: string }>(
        sql`select (select count(*) from oauth_flows)::text as f,
                   (select count(*) from oauth_flows where consumed_at is not null)::text as c,
                   (select count(*) from slack_installations)::text as i,
                   (select count(*) from slack_installation_secrets)::text as s`,
      )
    )[0];

  it("begin, find, complete: the workspace is installed for the flow's org by the flow's user, once", async () => {
    const [a, b, teamA, teamB] = await pair();
    const fa = await begin(a);
    const fb = await begin(b);
    expect([fa.outcome, fb.outcome]).toEqual(["begun", "begun"]);
    const [row] = await admin<Record<string, unknown>>(
      sql`select purpose, provider, org_id, user_id, session_id, host, ip_hmac, consumed_at,
                 extract(epoch from expires_at - created_at)::int as ttl
            from oauth_flows where state_hash = ${fa.stateHash}`,
    );
    expect(row).toEqual({
      purpose: "slack_install",
      provider: "slack",
      org_id: a.org,
      user_id: a.owner,
      session_id: a.session,
      host: null,
      ip_hmac: a.ip,
      consumed_at: null,
      ttl: 600,
    });
    // Finding consumes nothing and names the flow's own org.
    expect(await oauthFindSlackInstall(app, fa.stateHash)).toEqual({ orgId: a.org });
    expect(await oauthFindSlackInstall(app, fa.stateHash)).toEqual({ orgId: a.org });
    expect(await oauthFindSlackInstall(app, fb.stateHash)).toEqual({ orgId: b.org });
    expect(await oauthFindSlackInstall(app, fresh())).toBeNull();

    expect(await complete(fa.stateHash, a.org, teamA, 7)).toBe("installed");
    const mine = await live(a);
    expect(mine).toMatchObject({ orgId: a.org, teamId: teamA, installedByUserId: a.owner });
    const secret = await withOrg(pgx.worker, a.org, (tx) => slackInstallationSecretFor(tx));
    expect(Buffer.from(secret?.sealed.nonce ?? []).equals(Buffer.alloc(12, 7))).toBe(true);
    expect(await live(b)).toBeNull();
    // Used up: not found, and a second callback with it changes nothing.
    expect(await oauthFindSlackInstall(app, fa.stateHash)).toBeNull();
    const before = await counts();
    expect(await complete(fa.stateHash, a.org, teamA)).toBe("flow_invalid");
    expect(await counts()).toEqual(before);
    // B's flow is B's own.
    expect(await complete(fb.stateHash, b.org, teamB, 9)).toBe("installed");
    expect(await live(b)).toMatchObject({
      orgId: b.org,
      teamId: teamB,
      installedByUserId: b.owner,
    });
    expect((await live(a))?.teamId).toBe(teamA);
  });

  it("begin is refused for a session that is not a live one of exactly this user and org, for a locked org and for an org that has an installation", async () => {
    const [a, b, teamA] = await pair();
    const before = await counts();
    const revoked = await session(a.org, a.owner, a.person, a.ip);
    await admin(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${revoked}::uuid`,
    );
    for (const over of [
      { sessionId: b.session },
      { userId: b.owner },
      { org: b.org },
      { sessionId: revoked },
      { sessionId: crypto.randomUUID() },
    ])
      expect((await begin(a, over)).outcome).toBe("not_allowed");
    for (const over of [{ stateHash: "abc" }, { ttlSeconds: 0 }, { ttlSeconds: 601 }])
      await expectDbError(begin(a, over), /slack_begin_install: invalid argument/);
    expect(await counts()).toEqual(before);
    // An installed org is told before any redirect; the other tenant still begins.
    const f = await begin(a);
    expect(await complete(f.stateHash, a.org, teamA)).toBe("installed");
    const installed = await counts();
    expect((await begin(a)).outcome).toBe("org_has_installation");
    expect(await counts()).toEqual(installed);
    expect((await begin(b)).outcome).toBe("begun");
    // A locked org: a session made after the lock is refused too.
    await admin(sql`select * from set_account_lock(${b.org}::uuid, 'on', 'ops', 'test')`);
    const after = await session(b.org, b.owner, b.person, b.ip);
    expect((await begin(b)).outcome).toBe("not_allowed");
    expect((await begin(b, { sessionId: after })).outcome).toBe("not_allowed");
  });

  it("complete for another org than the flow's is refused and the flow stays good", async () => {
    const [a, b, teamA] = await pair();
    const f = await begin(a);
    const before = await counts();
    // B's callback with A's state: B's org context and B's org as the sealed org.
    const err = await complete(f.stateHash, b.org, teamA).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ActionError);
    expect((err as ActionError).code).toBe("forbidden");
    expect(await counts()).toEqual(before);
    expect(await live(b)).toBeNull();
    // The statement itself: neither the sealed org nor the session org may differ from the
    // flow's, whichever of the two is wrong.
    const raw = (contextOrg: string, sealedOrg: string) =>
      withOrg(app, contextOrg, (tx) =>
        tx.execute(
          sql`select slack_complete_install(${f.stateHash}, gen_random_uuid(), ${sealedOrg}::uuid, ${teamA},
                'k1', ${Buffer.alloc(12, 1)}::bytea, ${Buffer.alloc(40, 1)}::bytea)`,
        ),
      );
    for (const [contextOrg, sealedOrg] of [
      [b.org, b.org],
      [a.org, b.org],
      [b.org, a.org],
    ] as const)
      await expectDbError(raw(contextOrg, sealedOrg), /not for the org of the flow/);
    expect(await counts()).toEqual(before);
    expect(await live(a)).toBeNull();
    // A refused workspace id rolls the statement back as well.
    await expect(complete(f.stateHash, a.org, "not-a-team")).rejects.toBeInstanceOf(SlackInstallationInvalid); // prettier-ignore
    expect(await counts()).toEqual(before);
    expect(await complete(f.stateHash, a.org, teamA)).toBe("installed");
  });

  it("complete: not_allowed when the flow's session ended, its person was deleted or the org was locked; the flow is used up", async () => {
    const [a, b, teamA, teamB] = await pair();
    const [c] = await pair();
    const ended = async (end: () => Promise<unknown>, t: Signed, team: string) => {
      const f = await begin(t);
      await end();
      const before = await counts();
      expect(await complete(f.stateHash, t.org, team)).toBe("not_allowed");
      const after = await counts();
      expect(after).toEqual({ ...before, c: String(Number(before?.c) + 1) });
      expect(await live(t)).toBeNull();
      expect(await complete(f.stateHash, t.org, team)).toBe("flow_invalid");
    };
    await ended(() => admin(sql`update sessions set revoked_at = clock_timestamp() where id = ${a.session}::uuid`), a, teamA); // prettier-ignore
    await ended(() => admin(sql`select * from set_account_lock(${b.org}::uuid, 'on', 'ops', 'test')`), b, teamB); // prettier-ignore
    await ended(() => admin(sql`update people set deleted_at = now() where id = ${c.person}::uuid`), c, "T1C0"); // prettier-ignore
  });

  it("a taken workspace and a second flow of an installed org are told apart; both flows are used up", async () => {
    const [a, b, teamA, teamB] = await pair();
    const [a1, a2, b1] = [await begin(a), await begin(a), await begin(b)];
    expect(await complete(a1.stateHash, a.org, teamA)).toBe("installed");
    expect(await complete(b1.stateHash, b.org, teamA)).toBe("team_taken");
    expect(await complete(a2.stateHash, a.org, teamB)).toBe("org_has_installation");
    expect(await live(b)).toBeNull();
    expect((await live(a))?.teamId).toBe(teamA);
    for (const f of [a1, a2, b1]) expect(await oauthFindSlackInstall(app, f.stateHash)).toBeNull();
  });

  it("an expired flow is no flow, and concurrent callbacks of one state install once", async () => {
    const [a, b, teamA, teamB] = await pair();
    const short = await begin(a, { ttlSeconds: 1 });
    await new Promise((r) => setTimeout(r, 1100));
    expect(await oauthFindSlackInstall(app, short.stateHash)).toBeNull();
    expect(await complete(short.stateHash, a.org, teamA)).toBe("flow_invalid");
    expect(await live(a)).toBeNull();
    const f = await begin(b);
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => complete(f.stateHash, b.org, teamB, i + 1))); // prettier-ignore
    expect(all.filter((o) => o === "installed")).toHaveLength(1);
    expect(all.filter((o) => o === "flow_invalid")).toHaveLength(5);
  });

  it("an install flow is not a connect flow, and a connect flow is not an install flow", async () => {
    const [a, , teamA] = await pair();
    const install = await begin(a);
    const connectState = fresh();
    expect(
      await oauthBeginConnect(app, a.org, {
        userId: a.owner,
        sessionId: a.session,
        provider: "notion",
        stateHash: connectState,
        host: null,
        ttlSeconds: 600,
      }),
    ).toBe("begun");
    const before = await counts();
    for (const p of ["notion", "shopify", "webflow", "google"] as const)
      expect(await oauthFindConnect(app, install.stateHash, p)).toBeNull();
    expect(
      await oauthCompleteConnect(app, {
        stateHash: install.stateHash,
        provider: "notion",
        accountId: crypto.randomUUID(),
        orgId: a.org,
        label: "x",
        host: null,
        sealed: sealed(1),
      }),
    ).toBe("flow_invalid");
    expect(await oauthFindSlackInstall(app, connectState)).toBeNull();
    expect(await complete(connectState, a.org, teamA)).toBe("flow_invalid");
    expect(await counts()).toEqual(before);
    // Each still works for its own kind.
    expect(await oauthFindConnect(app, connectState, "notion")).toEqual({
      orgId: a.org,
      host: null,
    });
    expect(await complete(install.stateHash, a.org, teamA)).toBe("installed");
    // The table refuses a Slack flow with a host, without a session, or under another purpose.
    for (const q of [
      sql`insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at, org_id, user_id, session_id, host)
          values (gen_random_uuid(), 'slack_install', 'slack', ${fresh()}, ${a.ip}, now(), now() + interval '5 minutes', ${a.org}::uuid, ${a.owner}::uuid, ${a.session}::uuid, 'x.example')`,
      sql`insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at, org_id, user_id)
          values (gen_random_uuid(), 'slack_install', 'slack', ${fresh()}, ${a.ip}, now(), now() + interval '5 minutes', ${a.org}::uuid, ${a.owner}::uuid)`,
      sql`insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at, org_id, user_id, session_id)
          values (gen_random_uuid(), 'connect', 'slack', ${fresh()}, ${a.ip}, now(), now() + interval '5 minutes', ${a.org}::uuid, ${a.owner}::uuid, ${a.session}::uuid)`,
      sql`insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at, org_id, user_id, session_id)
          values (gen_random_uuid(), 'slack_install', 'notion', ${fresh()}, ${a.ip}, now(), now() + interval '5 minutes', ${a.org}::uuid, ${a.owner}::uuid, ${a.session}::uuid)`,
    ])
      await expectDbError(pgx.admin.execute(q), /oauth_flows_purpose/);
    // The app role reads no flow and calls nothing as PUBLIC.
    await expectDbError(app.execute(sql`select count(*) from oauth_flows`), /permission denied/);
  });
});
