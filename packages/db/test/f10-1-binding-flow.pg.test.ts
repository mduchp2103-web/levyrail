// F10-1 (ADR-029 §2.3, ADR-030 §2): a Discord or Teams binding completes a connect flow that this
// org's user began from a live session, for that provider. The flow is used once; another org's,
// another user's, another provider's, a used or an expired flow binds nothing and moves nothing.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { connectConnectorBinding, oauthBeginConnect } from "../src/index.js";
import { delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));

describePg("F10-1: a binding consumes the org's connect flow (real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  interface T {
    org: string;
    user: string;
    session: string;
    other: string;
  }
  const admin = <R>(q: ReturnType<typeof sql>) => queryRows<R>(pgx.admin, q);
  const owner = async (org: string, name: string): Promise<{ user: string; session: string }> => {
    const [u] = await admin<{ id: string; person: string }>(
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`${name}-${randomUUID()}@example.com`.toLowerCase()}) returning id)
          insert into users (id, org_id, display_name, person_id, role)
          select gen_random_uuid(), ${org}::uuid, ${name}, p.id, 'owner' from p
          returning id, person_id as person`,
    );
    if (u === undefined) throw new Error("no user");
    const [s] = await admin<{ id: string }>(
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          select gen_random_uuid(), ${org}::uuid, ${u.id}::uuid, ${u.person}::uuid, ${fresh()}, ${hash(name)},
                 t.at, t.at + interval '1 hour' from (select clock_timestamp() as at) t
          returning id`,
    );
    if (s === undefined) throw new Error("no session");
    return { user: u.id, session: s.id };
  };
  const tenant = async (name: string): Promise<T> => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const a = await owner(t.org, `${name}-a`);
    const b = await owner(t.org, `${name}-b`);
    return { org: t.org, user: a.user, session: a.session, other: b.user };
  };
  const pair = async (): Promise<[T, T]> => {
    const k = String(++n);
    return [await tenant(`FlA${k}`), await tenant(`FlB${k}`)];
  };
  const begin = async (t: T, provider: "discord" | "teams" | "notion", ttlSeconds = 600) => {
    const stateHash = fresh();
    const r = await oauthBeginConnect(pgx.app, t.org, {
      userId: t.user,
      sessionId: t.session,
      provider,
      stateHash,
      host: null,
      ttlSeconds,
    });
    expect(r).toBe("begun");
    return stateHash;
  };
  const bind = (t: T, stateHash: string, host: string, userId = t.user) =>
    connectConnectorBinding(pgx.app, t.org, {
      stateHash,
      id: randomUUID(),
      userId,
      provider: "discord",
      label: "Bot",
      host,
      objectIds: null,
    });
  const bindTeams = (t: T, stateHash: string, host: string, teams: readonly string[]) =>
    connectConnectorBinding(pgx.app, t.org, {
      stateHash,
      id: randomUUID(),
      userId: t.user,
      provider: "teams",
      label: "Bot",
      host,
      objectIds: teams,
    });
  const live = (host: string) =>
    admin<{ org: string }>(
      sql`select org_id as org from connector_accounts where host = ${host} and revoked_at is null order by org_id`,
    );
  const consumed = (stateHash: string) =>
    admin<{ used: boolean }>(
      sql`select consumed_at is not null as used from oauth_flows where state_hash = ${stateHash}`,
    );
  const guild = () => String(100000000000000000n + BigInt(++n) * 7919n);

  it("a flow of this org, user and provider binds once, and is consumed with the binding", async () => {
    const [a, b] = await pair();
    const g = guild();
    const s = await begin(a, "discord");
    expect((await bind(a, s, g))?.orgId).toBe(a.org);
    expect(await consumed(s)).toEqual([{ used: true }]);
    expect(await live(g)).toEqual([{ org: a.org }]);
    // Used once: the same state binds nothing more, here or for B.
    await expectDbError(bind(a, s, guild()), /no connect flow/);
    await expectDbError(bind(b, s, guild()), /no connect flow/);
    // B's own Teams flow binds B's teams.
    const t = randomUUID();
    const st = await begin(b, "teams");
    expect((await bindTeams(b, st, randomUUID(), [t]))?.orgId).toBe(b.org);
  });

  it("another org's flow, another user's, another provider's, an expired one: nothing binds or moves", async () => {
    const [a, b] = await pair();
    const g = guild();
    expect((await bind(b, await begin(b, "discord"), g))?.orgId).toBe(b.org);
    // A presents B's flow (B's org in the flow, A's in the session).
    const ofB = await begin(b, "discord");
    await expectDbError(bind(a, ofB, g), /no connect flow/);
    expect(await consumed(ofB)).toEqual([{ used: false }]);
    // A's flow, but another user of A names itself the actor.
    const ofA = await begin(a, "discord");
    await expectDbError(bind(a, ofA, g, a.other), /no connect flow/);
    // A Teams flow or a Notion flow does not bind a guild.
    await expectDbError(bind(a, await begin(a, "teams"), g), /no connect flow/);
    await expectDbError(bind(a, await begin(a, "notion"), g), /no connect flow/);
    // An expired flow.
    const old = await begin(a, "discord", 1);
    await admin(
      sql`update oauth_flows set created_at = created_at - interval '1 hour', expires_at = expires_at - interval '1 hour'
          where state_hash = ${old}`,
    );
    await expectDbError(bind(a, old, g), /no connect flow/);
    // A revoked session: the flow is not enough.
    const late = await begin(a, "discord");
    await admin(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${a.session}::uuid`,
    );
    await expectDbError(bind(a, late, g), /no connect flow/);
    // B still holds the guild, with no `moved` event; A's original flow is unused.
    expect(await live(g)).toEqual([{ org: b.org }]);
    expect(
      await admin(
        sql`select count(*)::int as n from connector_account_events where kind = 'connector.moved'
            and org_id in (${a.org}::uuid, ${b.org}::uuid)`,
      ),
    ).toEqual([{ n: 0 }]);
    expect(await consumed(ofA)).toEqual([{ used: false }]);
  });

  it("a Teams team B holds: A with no flow of its own takes nothing, and B keeps both teams", async () => {
    const [a, b] = await pair();
    const tenantId = randomUUID();
    const [t1, t2] = [randomUUID(), randomUUID()].sort();
    expect(
      (await bindTeams(b, await begin(b, "teams"), tenantId, [t1 ?? "", t2 ?? ""]))?.orgId,
    ).toBe(b.org);
    await expectDbError(bindTeams(a, fresh(), tenantId, [t1 ?? ""]), /no connect flow/);
    await expectDbError(
      bindTeams(a, await begin(b, "teams"), tenantId, [t1 ?? ""]),
      /no connect flow/,
    );
    expect(
      await admin<{ org: string; live: boolean }>(
        sql`select org_id as org, released_at is null as live from connector_account_objects
            where host = ${tenantId} order by object_id`,
      ),
    ).toEqual([
      { org: b.org, live: true },
      { org: b.org, live: true },
    ]);
  });
});
