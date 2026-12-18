// REAL POSTGRES, docs/api-spec-v1.md §4.18 (ADR-016): `GET /v1/agents/verified-rate` under role
// levyrail_app. Two tenants (A, B), each with its own agent, user, session and keys, and a client
// org of A. What is proved: the answer is the session org's own (also a client org's session) and
// matches its contract; the window is the parsed one, echoed in UTC; a bad window or parameter is
// 400 naming the field; a key is refused by kind; the request writes nothing.
import { randomUUID } from "node:crypto";
import { VerifiedRateResponse } from "@levyrail/contracts/api";
import { type ApiKeyScope, createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { action, workflow } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const PATH = "/v1/agents/verified-rate";
const NOW = new Date("2026-12-16T10:17:42.250Z");
const DAY = 86_400_000;

describePg("agents verified-rate route (api-spec §4.18, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      now: () => NOW,
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant): Promise<string> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`;
  };
  const get = (cookie: string, query = "") =>
    app.request(`${PATH}${query}`, { headers: { Cookie: cookie } });
  const read = async (cookie: string, query = "") => {
    const r = await get(cookie, query);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    return VerifiedRateResponse.parse(await r.json());
  };
  const problem = async (r: Response) => ({
    status: r.status,
    ...((await r.json()) as { code?: string; errors?: { path: string }[] }),
  });
  /** One real action per tenant; the others are copies of it with their state set (as in packages/db). */
  const template: Record<string, string> = {};
  /** One action of the tenant's agent, in the given state, created at `at`. */
  const act = async (
    t: DelegatedTenant,
    at: Date,
    ver = "VERIFIED",
    sandbox = false,
    auth = "AUTHORIZED",
    exec = "SUCCEEDED",
  ) => {
    const k = String(++n);
    if (template[t.org] === undefined) {
      const w = await workflow(pgx.admin, t, `w-${k}`);
      template[t.org] = (await action(pgx.admin, t, w, `k-${k}`)).id;
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        // outside every window of these tests
        await tx.execute(
          sql`update actions set created_at = '2000-01-01T00:00:00Z' where id = ${template[t.org]}::uuid`,
        );
      });
    }
    const set = {
      id: randomUUID(),
      idempotency_key: `copy-${k}`,
      post_id: `p-${k}`,
      authorization_status: auth,
      execution_status: exec,
      verification_status: ver,
      sandbox,
      created_at: at.toISOString(),
    };
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into actions select (jsonb_populate_record(x, ${JSON.stringify(set)}::jsonb)).*
              from actions x where x.id = ${template[t.org]}::uuid`,
      );
    });
  };
  const pair = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `VrA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `VrB${k}`, 1_000_000n);
    return { a, b, ca: await signIn(a), cb: await signIn(b) };
  };

  it("each org reads its own agents, counted over the default window (30 days to now), echoed in UTC", async () => {
    const { a, b, ca, cb } = await pair();
    for (let i = 0; i < 5; i++) await act(a, new Date(NOW.getTime() - (i + 1) * 3_600_000));
    await act(a, new Date(NOW.getTime() - 3_600_000), "FAILED");
    await act(a, new Date(NOW.getTime() - 3_600_000), "VERIFIED", true);
    await act(a, new Date(NOW.getTime() - 31 * DAY)); // before the default window
    await act(b, new Date(NOW.getTime() - 3_600_000), "FAILED");
    const ra = await read(ca);
    expect(ra.window).toEqual({ since: "2026-11-16T10:17:42.000Z", until: "2026-12-16T10:17:42.000Z" }); // prettier-ignore
    expect(ra.agents).toEqual([
      {
        agent_id: a.agent,
        agent_name: "writer",
        proposed: 6,
        denied_by_policy: 0,
        rejected: 0,
        invalidated: 0,
        lapsed: 0,
        pending: 0,
        execution_failed: 0,
        unknown: 0,
        verification_failed: 1,
        verified: 5,
        not_checked: 0,
        sandbox: 1,
        finished: 6,
        verified_rate_bp: 8333,
      },
    ]);
    const rb = await read(cb);
    expect(rb.agents.map((x) => [x.agent_id, x.verification_failed, x.verified_rate_bp])).toEqual([[b.agent, 1, null]]); // prettier-ignore
    // One agent by id; another org's agent, an unknown id and a value that is not a UUID: empty.
    expect((await read(ca, `?agent_id=${a.agent}`)).agents).toHaveLength(1);
    for (const id of [b.agent, randomUUID(), "x"])
      expect((await read(ca, `?agent_id=${encodeURIComponent(id)}`)).agents).toEqual([]);
    // Two reads of one window are equal.
    const q = "?since=2026-12-01T00:00:00Z&until=2026-12-16T12:00:00Z";
    expect(await read(ca, q)).toEqual(await read(ca, q));
  });

  it("an open verify job makes a done, unchecked action pending; a cancelled or done one does not", async () => {
    const { a, ca } = await pair();
    await act(a, new Date(NOW.getTime() - 3_600_000), "NOT_CHECKED");
    const [row] = await queryRows<{ id: string }>(pgx.admin, sql`select id from actions where org_id = ${a.org}::uuid and verification_status = 'NOT_CHECKED' and created_at > '2001-01-01'`); // prettier-ignore
    const job = (status: string) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`insert into jobs (id, org_id, kind, action_id, status, run_after, lease_until, claim_token, created_at)
            values (${randomUUID()}::uuid, ${a.org}::uuid, 'verify', ${row?.id}::uuid, ${status}, ${NOW.toISOString()}::timestamptz - interval '1 hour',
                    ${status === "claimed" ? NOW.toISOString() : null}::timestamptz, ${status === "claimed" ? randomUUID() : null}::uuid,
                    ${NOW.toISOString()}::timestamptz - interval '1 hour')`);
      });
    const cls = async () => {
      const [x] = (await read(ca)).agents;
      return { pending: x?.pending, not_checked: x?.not_checked };
    };
    expect(await cls()).toEqual({ pending: 0, not_checked: 1 });
    await job("cancelled");
    await job("done");
    expect(await cls()).toEqual({ pending: 0, not_checked: 1 });
    await job("queued");
    expect(await cls()).toEqual({ pending: 1, not_checked: 0 });
  });

  it("the window is the parsed one, in UTC; a bad window is 400 naming since or until, never an empty answer", async () => {
    const { a, ca } = await pair();
    await act(a, new Date("2026-12-10T08:00:00Z"));
    const r = await read(ca, `?since=${encodeURIComponent("2026-12-10T10:00:00+02:00")}&until=${encodeURIComponent("2026-12-10T08:00:00.001Z")}`); // prettier-ignore
    expect(r.window).toEqual({ since: "2026-12-10T08:00:00.000Z", until: "2026-12-10T08:00:00.001Z" }); // prettier-ignore
    expect(r.agents[0]?.verified).toBe(1);
    expect((await read(ca, "?since=2026-12-10T08:00:00.001Z")).agents[0]?.verified).toBe(0);
    // Only `since`: `until` is now. Only `until`: `since` is 30 days before it.
    expect((await read(ca, "?since=2026-12-01T00:00:00Z")).window.until).toBe(
      "2026-12-16T10:17:42.000Z",
    ); // the request time in whole seconds
    expect((await read(ca, "?until=2026-12-02T00:00:00Z")).window).toEqual({ since: "2026-11-02T00:00:00.000Z", until: "2026-12-02T00:00:00.000Z" }); // prettier-ignore
    expect((await read(ca, `?until=${encodeURIComponent("2026-12-02T03:00:00+03:00")}`)).window.until).toBe("2026-12-02T00:00:00.000Z"); // prettier-ignore
    const bad: [string, string][] = [
      ["?since=yesterday", "$.since"],
      ["?until=2026-12-01", "$.until"],
      ["?since=2026-12-02T00:00:00Z&until=2026-12-02T00:00:00Z", "$.since"],
      ["?since=2025-12-01T00:00:00Z&until=2026-12-02T00:00:00.001Z", "$.since"], // 366 days and 1 ms
      ["?since=2026-12-17T00:00:00Z", "$.since"], // after now, the default until
      ["?until=2026-12-02T00:00:00Z&since=2026-12-03T00:00:00Z", "$.since"],
      ["?org_id=x", "$.org_id"],
      ["?since=2026-12-01T00:00:00Z&since=2026-12-02T00:00:00Z", "$.since"],
      ["?until=0001-01-20T00:00:00Z", "$.since"], // the default since is before year 1
      [
        `?since=${encodeURIComponent("0001-01-01T00:00:00+01:00")}&until=0001-01-02T00:00:00Z`,
        "$.since",
      ],
      [
        `?since=9999-12-31T00:00:00Z&until=${encodeURIComponent("9999-12-31T23:59:59-23:59")}`,
        "$.until",
      ],
    ];
    for (const [query, path] of bad) {
      const p = await problem(await get(ca, query));
      expect([query, p.status, p.code, p.errors?.map((e) => e.path)]).toEqual([query, 400, "validation_failed", [path]]); // prettier-ignore
    }
    // 366 days is allowed.
    expect((await get(ca, "?since=2025-12-01T00:00:00Z&until=2026-12-02T00:00:00Z")).status).toBe(200); // prettier-ignore
  });

  it("every class field carries its own count", async () => {
    const { a, ca } = await pair();
    const at = new Date(NOW.getTime() - 3_600_000);
    const each: [number, string, string, string][] = [
      [1, "DENIED", "NOT_STARTED", "NOT_CHECKED"],
      [2, "REJECTED", "NOT_STARTED", "NOT_CHECKED"],
      [3, "INVALIDATED", "NOT_STARTED", "NOT_CHECKED"],
      [4, "EXPIRED", "NOT_STARTED", "NOT_CHECKED"],
      [5, "AUTHORIZED", "NOT_STARTED", "NOT_CHECKED"],
      [6, "AUTHORIZED", "FAILED", "NOT_CHECKED"],
      [7, "AUTHORIZED", "UNKNOWN", "NOT_CHECKED"],
      [8, "AUTHORIZED", "SUCCEEDED", "FAILED"],
      [9, "AUTHORIZED", "SUCCEEDED", "VERIFIED"],
      [10, "AUTHORIZED", "SUCCEEDED", "NOT_CHECKED"],
    ];
    for (const [count, auth, exec, ver] of each)
      for (let i = 0; i < count; i++) await act(a, at, ver, false, auth, exec);
    const [x] = (await read(ca)).agents;
    expect(x).toEqual({
      agent_id: a.agent,
      agent_name: "writer",
      proposed: 55,
      denied_by_policy: 1,
      rejected: 2,
      invalidated: 3,
      lapsed: 4,
      pending: 5,
      execution_failed: 6,
      unknown: 7,
      verification_failed: 8,
      verified: 9,
      not_checked: 10,
      sandbox: 0,
      finished: 40,
      verified_rate_bp: 2250,
    });
  });

  it("a database failure stays a server error, never a validation answer", async () => {
    const { ca } = await pair();
    await pgx.admin.execute(sql`revoke select on action_agents from levyrail_app`);
    try {
      expect((await get(ca)).status).toBe(500);
    } finally {
      await pgx.admin.execute(sql`grant select on action_agents to levyrail_app`);
    }
    expect((await get(ca)).status).toBe(200);
  });

  it("an agency's session never sees its client org's agents, and a client org's session sees only its own", async () => {
    const { a, b, ca, cb } = await pair();
    await pgx.admin.execute(sql`update organizations set parent_org_id = ${a.org}::uuid where id = ${b.org}::uuid`); // prettier-ignore
    await act(b, new Date(NOW.getTime() - 3_600_000));
    expect((await read(ca)).agents.map((x) => [x.agent_id, x.proposed])).toEqual([[a.agent, 0]]);
    expect((await read(cb)).agents.map((x) => [x.agent_id, x.verified])).toEqual([[b.agent, 1]]);
    expect((await read(ca, `?agent_id=${b.agent}`)).agents).toEqual([]);
  });

  it("no key is a session: an agent key by kind, a person's key as not a session; the read writes nothing", async () => {
    const { a, ca } = await pair();
    const key = async (scopes: ApiKeyScope[], agent: boolean) =>
      (
        await createApiKey(pgx.admin, a.org, scopes, {
          pepper: PEPPER,
          ...(agent ? { agentId: a.agent } : { userId: a.user }),
        })
      ).key;
    const agent = await key(["actions:write", "actions:read"], true);
    const human = await key(["actions:read"], false);
    expect(await problem(await call(app, "GET", PATH, agent))).toMatchObject({ status: 403, code: "wrong_principal_kind" }); // prettier-ignore
    expect(await problem(await call(app, "GET", PATH, human))).toMatchObject({ status: 403, code: "session_required" }); // prettier-ignore
    expect((await call(app, "GET", PATH, "lr_test_nope_nope")).status).toBe(401);
    expect((await app.request(PATH)).status).toBe(401);
    const both = await app.request(PATH, { headers: { Cookie: ca, Authorization: `Bearer ${human}` } }); // prettier-ignore
    expect(await problem(both)).toMatchObject({ status: 400, code: "ambiguous_credentials" });
    const count = async () =>
      queryRows<{ n: string }>(pgx.admin, sql`select ((select count(*) from actions) + (select count(*) from jobs) + (select count(*) from api_keys))::text as n`); // prettier-ignore
    const before = await count();
    expect((await get(ca)).status).toBe(200);
    expect(await count()).toEqual(before);
    await pgx.admin.execute(
      sql`select * from set_account_lock(${a.org}::uuid, 'on', 'ops', 'test')`,
    );
    expect(await problem(await get(ca))).toMatchObject({ status: 403, code: "account_locked" });
  });
});
