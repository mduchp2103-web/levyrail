// REAL POSTGRES, ADR-032 §3.8, docs/api-spec-v1.md §6.5: `GET /v1/usage` carries `api_keys {limit,
// live}` for a person (a human key) and never for an agent key. `live` is the count that
// `409 key_limit_reached` uses: the org's own keys, unrevoked and not expired (a sandbox key counts, like
// every other row of `api_keys`; an OAuth grant is counted too once it is a row there). Two tenants (A, B) and an agency
// with a client: no other org's key is in the count, and an agency does not see its client's.
import { randomUUID } from "node:crypto";
import { UsageResponse } from "@levyrail/contracts/api";
import { ApiKeyLimitError, createApiKey, revokeApiKey, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const SESSION_SECRET = "s".repeat(40);

describePg("GET /v1/usage: api_keys (ADR-032 §3.8, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  const build = (maxLiveKeys?: number) =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      now: () => new Date(),
      session: { sessionSecret: SESSION_SECRET },
      ...(maxLiveKeys === undefined ? {} : { maxLiveKeys }),
    });

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Ak");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const person = async (o: Org) =>
    (
      await createApiKey(pgx.admin, o.org, ["actions:read", "approvals:decide"], {
        pepper: PEPPER,
        userId: await w.person(o, "admin"),
      })
    ).key;
  const agent = async (o: Org, sandbox = false) =>
    (
      await createApiKey(pgx.admin, o.org, ["actions:read", "actions:write"], {
        pepper: PEPPER,
        agentId: o.agent,
        ...(sandbox ? { sandbox: true } : {}),
      })
    ).key;
  /** The dashboard's credential: a session of a new user of `o`, as the verify route leaves it. */
  const cookie = async (o: Org): Promise<string> => {
    const [personId, user, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`ak-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${o.org}::uuid, 'ak', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${o.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             t.c, t.c + interval '8 hours'
      from (select clock_timestamp() as c) t`);
    return `${SESSION_COOKIE}=${sealSession(SESSION_SECRET, id, secret)}`;
  };
  const get = async (a: ReturnType<typeof build>, key: string) => {
    const r = await call(a, "GET", "/v1/usage", key);
    expect(r.status).toBe(200);
    const json = (await r.json()) as Record<string, unknown>;
    UsageResponse.parse(json);
    return json;
  };
  const live = (o: { org: string }) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from api_keys
           where org_id = ${o.org}::uuid and revoked_at is null
             and (expires_at is null or expires_at > now())`,
    ).then((r) => Number(r[0]?.n));

  it("a person's key gets api_keys {limit, live}: the default limit 10 and the org's live keys", async () => {
    const [a] = await w.pair();
    const app = build();
    const key = await person(a);
    await agent(a);
    const body = await get(app, key);
    expect(body.api_keys).toEqual({ limit: 10, live: await live(a) });
    expect((body.api_keys as { live: number }).live).toBeGreaterThanOrEqual(2);
  });

  it("an agent key gets no api_keys at all (least disclosure), in either org, a sandbox agent key neither", async () => {
    const [a, b] = await w.pair();
    const app = build();
    for (const o of [a, b]) {
      await person(o); // the org holds keys: the field is absent because of the credential
      expect("api_keys" in (await get(app, await agent(o)))).toBe(false);
      expect("api_keys" in (await get(app, await agent(o, true)))).toBe(false);
    }
  });

  it("a dashboard session gets api_keys {limit, live}, each org its own", async () => {
    const [a, b] = await w.pair();
    const app = build(7);
    await agent(b);
    await agent(b);
    const read = async (cookieHeader: string) => {
      const r = await app.request("/v1/usage", { headers: { Cookie: cookieHeader } });
      expect(r.status).toBe(200);
      return UsageResponse.parse(await r.json()).api_keys;
    };
    const ua = await read(await cookie(a));
    const ub = await read(await cookie(b));
    expect(ua).toEqual({ limit: 7, live: await live(a) });
    expect(ub).toEqual({ limit: 7, live: await live(b) });
    expect(ub?.live).toBeGreaterThan(ua?.live ?? 0);
  });

  it("the limit is the one the route is told (LEVYRAIL_FREE_MAX_KEYS)", async () => {
    const [a] = await w.pair();
    const body = await get(build(3), await person(a));
    expect((body.api_keys as { limit: number }).limit).toBe(3);
  });

  it("a revoked key and an expired key are not live; a sandbox key is, as for the 409 count", async () => {
    const [a] = await w.pair();
    const app = build();
    const key = await person(a);
    const liveOf = async () => ((await get(app, key)).api_keys as { live: number }).live;
    const before = await liveOf();
    const revoked = await createApiKey(pgx.admin, a.org, ["actions:read"], { pepper: PEPPER, agentId: a.agent }); // prettier-ignore
    expect(await liveOf()).toBe(before + 1);
    await withOrg(pgx.admin, a.org, (tx) => revokeApiKey(tx, revoked.id));
    expect(await liveOf()).toBe(before);
    // a key that has already expired: inserted as a trial key of an hour ago would be
    await pgx.admin.execute(sql`
      insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, created_at, expires_at)
      select gen_random_uuid(), ${a.org}::uuid, 'lr_test_akexp001', ${"a".repeat(64)},
             array['actions:write'], ${a.agent}::uuid,
             statement_timestamp() - interval '25 hours', statement_timestamp() - interval '1 hour'`);
    expect(await liveOf()).toBe(before);
    await agent(a, true);
    expect(await liveOf()).toBe(before + 1);
    expect(await liveOf()).toBe(await live(a));
  });

  it("`live` is what the 409 check counts: at live == limit a create is refused, one more and it is not", async () => {
    const [a] = await w.pair();
    const app = build();
    const key = await person(a);
    const creator = await w.person(a, "admin");
    const ROLLBACK = new Error("rollback");
    // does a person's create (the trigger of migration 0070) refuse when the limit is `max`?
    const refused = async (max: number) => {
      try {
        await withOrg(pgx.app, a.org, async (tx) => {
          await createApiKey(tx, a.org, ["actions:read"], {
            pepper: PEPPER,
            agentId: a.agent,
            createdBy: { userId: creator, maxLiveKeys: max },
          });
          throw ROLLBACK; // allowed: undo it, the count stays as it is
        });
      } catch (e) {
        if (e === ROLLBACK) return false;
        if (e instanceof ApiKeyLimitError) return true;
        throw e;
      }
      return false;
    };
    const agree = async () => {
      const n = ((await get(app, key)).api_keys as { live: number }).live;
      expect(n).toBeGreaterThanOrEqual(1);
      expect(await refused(n)).toBe(true);
      if (n < 1000) expect(await refused(n + 1)).toBe(false);
      return n;
    };
    const n0 = await agree();
    await agent(a);
    expect(await agree()).toBe(n0 + 1);
    await agent(a, true); // a sandbox key counts for the 409 check
    expect(await agree()).toBe(n0 + 2);
    const gone = await createApiKey(pgx.admin, a.org, ["actions:read"], { pepper: PEPPER, agentId: a.agent }); // prettier-ignore
    expect(await agree()).toBe(n0 + 3);
    await withOrg(pgx.admin, a.org, (tx) => revokeApiKey(tx, gone.id)); // one revoked key frees a slot
    expect(await agree()).toBe(n0 + 2);
    await pgx.admin.execute(sql`
      insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, created_at, expires_at)
      select gen_random_uuid(), ${a.org}::uuid, 'lr_test_akexp002', ${"b".repeat(64)},
             array['actions:write'], ${a.agent}::uuid,
             statement_timestamp() - interval '25 hours', statement_timestamp() - interval '1 hour'`);
    expect(await agree()).toBe(n0 + 2); // an expired key is not live for either
  });

  it("B's keys are not A's count, and A's person sees A's number only", async () => {
    const [a, b] = await w.pair();
    const app = build();
    const ka = await person(a);
    const kb = await person(b);
    await agent(b);
    await agent(b);
    await agent(b);
    const ua = (await get(app, ka)).api_keys as { live: number };
    const ub = (await get(app, kb)).api_keys as { live: number };
    expect(ua.live).toBe(await live(a));
    expect(ub.live).toBe(await live(b));
    expect(ub.live).toBeGreaterThan(ua.live);
  });

  it("an agency's person counts the agency's own keys, never a client's", async () => {
    const [a] = await w.pair();
    const agencyId = await createOrg(pgx.admin, "Ak agency", "platform", null);
    const clientId = await createOrg(pgx.admin, "Ak client", "seller", agencyId);
    const agency = { ...a, org: agencyId };
    const client = { ...a, org: clientId };
    const app = build();
    // keys of the client: they must not move the agency's number
    for (let i = 0; i < 4; i++)
      await createApiKey(pgx.admin, clientId, ["actions:read"], { pepper: PEPPER });
    const key = (
      await createApiKey(pgx.admin, agencyId, ["actions:read", "approvals:decide"], {
        pepper: PEPPER,
        userId: await w.person(agency, "admin"),
      })
    ).key;
    const n = ((await get(app, key)).api_keys as { live: number }).live;
    expect(n).toBe(await live(agency));
    expect(await live(client)).toBe(4);
    expect(n).toBeLessThan(4);
  });
});
