// REAL POSTGRES, LEV-019: the three routes of docs/api-spec-v1.md §4.6a and `set_by` + `rule` on
// GET /v1/kill-switch (docs/debut/f4-anomaly-kill-switch-spec.md; ADR-008 §2.5a), under role
// levyrail_app. Every case makes its own two tenants (A, B), each with its own site, agent, user,
// budget and keys; the alerts and the switches are the ones the scan itself wrote.
import { randomUUID } from "node:crypto";
import { AnomalyAlertList, AnomalySettings, KillSwitchStatus } from "@levyrail/contracts/api";
import { type ApiKeyScope, createApiKey, scanAnomalies } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const DEFAULTS = {
  spend_rate: { enabled: true, threshold: 50, auto_switch: "off", source: "default" },
  failure_burst: { enabled: true, threshold: 5, auto_switch: "on", source: "default" },
  overage: { enabled: true, source: "default" },
  updated_at: null,
};
const BODY = {
  spend_rate: { enabled: true, threshold: 80, auto_switch: "on" },
  failure_burst: { enabled: false, threshold: 9, auto_switch: "off" },
  overage: { enabled: false },
};

describePg("anomaly routes and who set a kill switch (LEV-019, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger: { error: () => undefined },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `ArA${k}`, 1_000_000n, { personOwner: true }),
      await delegatedTenant(pgx, `ArB${k}`, 1_000_000n, { personOwner: true }),
    ];
  };
  const key = async (t: DelegatedTenant, scopes: ApiKeyScope[], agent = false) =>
    (
      await createApiKey(pgx.admin, t.org, scopes, {
        pepper: PEPPER,
        ...(agent ? { agentId: t.agent } : { userId: t.user }),
      })
    ).key;
  const person = (t: DelegatedTenant) => key(t, ["actions:read", "kill_switch:write"]);
  const fail = async (t: DelegatedTenant, apiKey: string, count: number) => {
    for (let i = 0; i < count; i++)
      await reportDelegated(pgx.app, await startDelegated(pgx.app, t, apiKey), "failed");
  };
  const body = async (r: Response) => (await r.json()) as Record<string, unknown>;
  const alerts = async (k: string) => {
    const r = await call(app, "GET", "/v1/anomaly/alerts", k);
    expect(r.status).toBe(200);
    return AnomalyAlertList.parse(await r.json());
  };
  const settings = async (k: string) => {
    const r = await call(app, "GET", "/v1/anomaly/settings", k);
    expect(r.status).toBe(200);
    return AnomalySettings.parse(await r.json());
  };
  const status = async (k: string) => {
    const r = await call(app, "GET", "/v1/kill-switch", k);
    expect(r.status).toBe(200);
    return KillSwitchStatus.parse(await r.json());
  };
  const events = (t: DelegatedTenant) =>
    queryRows<{ actor_user_id: string }>(
      pgx.admin,
      sql`select actor_user_id from anomaly_settings_events where org_id = ${t.org}`,
    );

  it("alerts: a person reads the org's own, newest first, with the switch each turned on", async () => {
    const [a, b] = await pair();
    const [ka, kb] = [await person(a), await person(b)];
    expect(await alerts(ka)).toEqual({ data: [], more: false });
    expect((await status(ka)).org).toEqual({ state: "off", since: null });

    await fail(a, a.keys[0], 5);
    await scanAnomalies(pgx.app);
    // 60 % of the monthly limit held within the hour: an alert, no switch (the default).
    await startDelegated(pgx.app, a, a.keys[1], { cap: 600_000n, token: false });
    await scanAnomalies(pgx.app);

    const list = await alerts(ka);
    expect(list.more).toBe(false);
    expect(list.data.map((x) => x.rule)).toEqual(["spend_rate", "failure_burst"]);
    const [spend, burst] = list.data;
    expect(burst).toMatchObject({
      observed: 5,
      threshold: 5,
      api_key_id: a.keys[0],
      budget: null,
      spend: null,
      kill_switch: { scope: "api_key", api_key_id: a.keys[0] },
    });
    expect(spend).toMatchObject({
      threshold: 50,
      api_key_id: null,
      budget: { budget_id: a.budget, currency: "USD" },
      spend: { limit_micros: "1000000" },
      kill_switch: null,
    });
    expect(BigInt(spend?.spend?.observed_micros ?? "0")).toBeGreaterThanOrEqual(600_000n);
    // The other tenant sees none of it, in the alerts or in its switches.
    expect(await alerts(kb)).toEqual({ data: [], more: false });
    expect((await status(kb)).api_keys).toEqual([]);

    // Who set the switch: the system, with the rule; an agent key of the org reads it too.
    const on = await status(ka);
    expect(on.api_keys).toEqual([
      {
        api_key_id: a.keys[0],
        state: "on",
        since: on.api_keys[0]?.since,
        set_by: "system",
        rule: "failure_burst",
      },
    ]);
    expect(on.org).toEqual({ state: "off", since: null });
    expect((await status(await key(a, ["actions:read"], true))).api_keys).toEqual(on.api_keys);
    // A person turns it off: the row is the person's, and no rule is named any more.
    const off = await call(app, "POST", "/v1/kill-switch", ka, {
      scope: "api_key",
      api_key_id: a.keys[0],
      state: "off",
      reason: "looked at it",
    });
    expect(off.status).toBe(201);
    expect((await status(ka)).api_keys).toMatchObject([
      { api_key_id: a.keys[0], state: "off", set_by: "person", rule: null },
    ]);
    // An org switch a person set is the person's.
    await call(app, "POST", "/v1/kill-switch", kb, { scope: "org", state: "on", reason: "stop" });
    expect((await status(kb)).org).toMatchObject({ state: "on", set_by: "person", rule: null });
  });

  it("an org switch the system set names spend_rate; more is true past 100 alerts", async () => {
    const [a, b] = await pair();
    const [ka, kb] = [await person(a), await person(b)];
    const put = await call(app, "PUT", "/v1/anomaly/settings", ka, {
      ...BODY,
      spend_rate: { enabled: true, threshold: 50, auto_switch: "on" },
    });
    expect(put.status).toBe(200);
    await startDelegated(pgx.app, a, a.keys[0], { cap: 600_000n, token: false });
    await scanAnomalies(pgx.app);
    const s = await status(ka);
    expect(s.org).toEqual({
      state: "on",
      since: s.org.since,
      set_by: "system",
      rule: "spend_rate",
    });
    expect((await alerts(ka)).data[0]?.kill_switch).toEqual({ scope: "org", api_key_id: null });
    expect((await status(kb)).org).toEqual({ state: "off", since: null });

    // 101 alerts of B (written as the owner, each in its own window): a page of 100 and `more`.
    await pgx.admin.execute(sql`
      insert into anomaly_alerts (id, org_id, rule, budget_id, window_start, window_end, observed, threshold, recorded_at)
      select gen_random_uuid(), ${b.org}::uuid, 'overage', ${b.budget}::uuid,
             now() - make_interval(hours => g + 1), now() - make_interval(hours => g), 1, 1,
             now() - make_interval(hours => g)
        from generate_series(1, 101) g`);
    const page = await alerts(kb);
    expect(page.data).toHaveLength(100);
    expect(page.more).toBe(true);
    const times = page.data.map((x) => Date.parse(x.recorded_at));
    expect(times).toEqual([...times].sort((x, y) => y - x));
    expect((await alerts(ka)).data).toHaveLength(1);
  });

  it("person only: an agent key is refused on all three; a query parameter is a 400", async () => {
    const [a] = await pair();
    const agent = await key(a, ["actions:read", "actions:write"], true);
    for (const [method, path, sent] of [
      ["GET", "/v1/anomaly/alerts", undefined],
      ["GET", "/v1/anomaly/settings", undefined],
      ["PUT", "/v1/anomaly/settings", BODY],
    ] as const) {
      const r = await call(app, method, path, agent, sent);
      expect(r.status, `${method} ${path}`).toBe(403);
      expect((await body(r)).code).toBe("wrong_principal_kind");
      const q = await call(app, method, `${path}?org_id=${a.org}`, await person(a), sent);
      expect(q.status, `${method} ${path}?`).toBe(400);
      expect((await body(q)).code).toBe("validation_failed");
    }
    // A person without the write scope reads, and does not save.
    const reader = await key(a, ["actions:read"]);
    expect(await settings(reader)).toEqual(DEFAULTS);
    const r = await call(app, "PUT", "/v1/anomaly/settings", reader, BODY);
    expect(r.status).toBe(403);
    expect((await body(r)).code).toBe("forbidden_scope");
    expect(await events(a)).toEqual([]);
    expect(await settings(reader)).toEqual(DEFAULTS);
  });

  it("settings: defaults, a save of the whole object by the person, the same body changes nothing", async () => {
    const [a, b] = await pair();
    const [ka, kb] = [await person(a), await person(b)];
    expect(await settings(ka)).toEqual(DEFAULTS);

    for (const bad of [
      { ...BODY, spend_rate: { ...BODY.spend_rate, threshold: 0 } },
      { ...BODY, spend_rate: { ...BODY.spend_rate, threshold: 101 } },
      { ...BODY, failure_burst: { ...BODY.failure_burst, threshold: 1001 } },
      { ...BODY, failure_burst: { ...BODY.failure_burst, threshold: 2.5 } },
      { ...BODY, failure_burst: { ...BODY.failure_burst, auto_switch: true } },
      { ...BODY, org_id: b.org },
      { ...BODY, overage: { enabled: true, source: "set" } },
      { spend_rate: BODY.spend_rate, failure_burst: BODY.failure_burst },
    ]) {
      const r = await call(app, "PUT", "/v1/anomaly/settings", ka, bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect((await body(r)).code).toBe("validation_failed");
    }
    expect(await events(a)).toEqual([]);

    const saved = await call(app, "PUT", "/v1/anomaly/settings", ka, BODY);
    expect(saved.status).toBe(200);
    const stored = AnomalySettings.parse(await saved.json());
    expect(stored).toEqual({
      spend_rate: { ...BODY.spend_rate, source: "set" },
      failure_burst: { ...BODY.failure_burst, source: "set" },
      overage: { enabled: false, source: "set" },
      updated_at: stored.updated_at,
    });
    expect(stored.updated_at).not.toBeNull();
    expect(await settings(ka)).toEqual(stored);
    expect(await events(a)).toEqual([{ actor_user_id: a.user }]);
    // The same body again: the same answer, no new save.
    const again = await call(app, "PUT", "/v1/anomaly/settings", ka, BODY);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(stored);
    expect(await events(a)).toHaveLength(1);
    // Another body is a new save; the other tenant keeps its defaults throughout.
    const next = await call(app, "PUT", "/v1/anomaly/settings", ka, {
      ...BODY,
      overage: { enabled: true },
    });
    expect(AnomalySettings.parse(await next.json()).overage).toEqual({
      enabled: true,
      source: "set",
    });
    expect(await events(a)).toHaveLength(2);
    expect(await settings(kb)).toEqual(DEFAULTS);
    expect(await events(b)).toEqual([]);
  });

  it("a session saves with its CSRF token only; a save that cannot take its lock is a 503 and changes nothing", async () => {
    const [a, b] = await pair();
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`ann-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${a.org}::uuid, 'ann', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${a.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    const cookie = `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`;
    const send = (csrf: string | null) =>
      app.request("/v1/anomaly/settings", {
        method: "PUT",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
          ...(csrf === null ? {} : { "X-CSRF-Token": csrf }),
        },
        body: JSON.stringify(BODY),
      });
    const refused = await send(null);
    expect(refused.status).toBe(403);
    expect((await body(refused)).code).toBe("csrf_failed");
    expect(await events(a)).toEqual([]);
    expect((await send(csrfToken(SECRET, id))).status).toBe(200);
    expect(await events(a)).toEqual([{ actor_user_id: user }]);
    const read = await app.request("/v1/anomaly/alerts", { headers: { Cookie: cookie } });
    expect(read.status).toBe(200);

    // Another transaction holds the org's row: the save waits its bounded time, then 503.
    const ka = await person(a);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from anomaly_settings where org_id = ${a.org} for update`);
      locked();
      await held;
    });
    await isLocked;
    const busy = await call(app, "PUT", "/v1/anomaly/settings", ka, {
      ...BODY,
      overage: { enabled: true },
    });
    release();
    await holder;
    expect(busy.status).toBe(503);
    expect((await body(busy)).code).toBe("service_unavailable");
    expect(busy.headers.get("Retry-After")).toBe("1");
    expect((await settings(ka)).overage.enabled).toBe(false);
    expect(await events(a)).toHaveLength(1);
    expect(await settings(await person(b))).toEqual(DEFAULTS);
  }, 30_000);
});
