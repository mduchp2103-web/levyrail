// REAL POSTGRES: migration 0058 (LEV-019; docs/debut/f4-anomaly-kill-switch-spec.md §7;
// ADR-008 §2.5a) under role levyrail_app. Every case makes its own two tenants (A, B), each
// with its own site, agent, user, USD budget and two agent keys.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ANOMALY_DEFAULTS,
  type Db,
  listAnomalyAlerts,
  readAnomalySettings,
  readKillSwitchSetBy,
  scanAnomalies,
  setAnomalySettings,
  setKillSwitch,
  withOrg,
} from "../src/index.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

interface Alert {
  rule: string;
  api_key_id: string | null;
  budget_id: string | null;
  observed: number;
  threshold: number;
  observed_micros: string | null;
  limit_micros: string | null;
  kill_switch_id: string | null;
}
interface Switch {
  id: string;
  scope: string;
  api_key_id: string | null;
  state: string;
  actor_kind: string;
  actor_label: string | null;
  reason: string;
}

describePg("anomaly alerts and the automatic kill switch (0058, real Postgres)", () => {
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

  const LIMIT = 1_000_000n;
  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `AnA${k}`, LIMIT),
      await delegatedTenant(pgx, `AnB${k}`, LIMIT),
    ];
  };
  const alerts = (t: DelegatedTenant) =>
    queryRows<Alert>(
      pgx.admin,
      sql`select rule, api_key_id, budget_id, observed, threshold, observed_micros::text,
                 limit_micros::text, kill_switch_id
            from anomaly_alerts where org_id = ${t.org} order by recorded_at`,
    );
  const switches = (t: DelegatedTenant) =>
    queryRows<Switch>(
      pgx.admin,
      sql`select id, scope, api_key_id, state, actor_kind, actor_label, reason
            from kill_switches where org_id = ${t.org} order by seq`,
    );
  const covers = async (t: DelegatedTenant, key: string) =>
    (
      await withOrg(app, t.org, (tx) =>
        queryRows<{ c: string | null }>(
          tx,
          sql`select kill_switch_covers(${t.org}::uuid, ${key}::uuid) as c`,
        ),
      )
    )[0]?.c ?? null;
  /** `count` actions of `key` that ended FAILED (or UNKNOWN for every second one). */
  const fail = async (t: DelegatedTenant, key: string, count: number) => {
    for (let i = 0; i < count; i++) {
      const s = await startDelegated(app, t, key);
      await reportDelegated(app, s, i % 2 === 0 ? "failed" : "unknown");
    }
  };
  const set = (t: DelegatedTenant, over: Partial<typeof ANOMALY_DEFAULTS>, userId = t.user) =>
    setAnomalySettings(app, t.org, { ...ANOMALY_DEFAULTS, ...over, userId });

  it("failure_burst: five bad ends of one key give one alert and switch that key off, nothing else", async () => {
    const [a, b] = await pair();
    await fail(a, a.keys[0], 4);
    await fail(a, a.keys[1], 4);
    await fail(b, b.keys[0], 4);
    for (let i = 0; i < 5; i++)
      await reportDelegated(app, await startDelegated(app, b, b.keys[1]), "succeeded");
    await scanAnomalies(app);
    expect(await alerts(a)).toEqual([]);
    expect(await alerts(b)).toEqual([]);

    await fail(a, a.keys[0], 1);
    // Two scans at once: one alert, one switch row.
    await Promise.all([scanAnomalies(app), scanAnomalies(app)]);
    await scanAnomalies(app);
    const sw = await switches(a);
    expect(sw).toEqual([
      {
        id: sw[0]?.id,
        scope: "api_key",
        api_key_id: a.keys[0],
        state: "on",
        actor_kind: "system",
        actor_label: "anomaly",
        reason: "anomaly:failure_burst",
      },
    ]);
    expect(await alerts(a)).toEqual([
      {
        rule: "failure_burst",
        api_key_id: a.keys[0],
        budget_id: null,
        observed: 5,
        threshold: 5,
        observed_micros: null,
        limit_micros: null,
        kill_switch_id: sw[0]?.id,
      },
    ]);
    expect(await covers(a, a.keys[0])).toBe("api_key");
    expect(await covers(a, a.keys[1])).toBeNull();
    expect(await covers(b, b.keys[0])).toBeNull();
    expect(await switches(b)).toEqual([]);
    expect(await alerts(b)).toEqual([]);
    // The tenant learns who set the switch; the row itself stays behind the policy of 0042, and
    // another tenant is refused.
    expect(await withOrg(app, a.org, (tx) => readKillSwitchSetBy(tx, a.org))).toEqual([
      { scope: "api_key", apiKeyId: a.keys[0], state: "on", setBy: "system" },
    ]);
    await expectDbError(
      withOrg(app, b.org, (tx) => readKillSwitchSetBy(tx, a.org)),
      /organization not visible/,
    );
    const direct = await withOrg(app, a.org, (tx) =>
      queryRows<{ id: string }>(tx, sql`select id from kill_switches where org_id = ${a.org}`),
    );
    expect(direct).toEqual([]);

    // A person turns it off: the same failures never turn it on again; new ones do.
    await setKillSwitch(app, a.org, {
      userId: a.user,
      scope: "api_key",
      apiKeyId: a.keys[0],
      state: "off",
      reason: "looked at it",
    });
    await scanAnomalies(app);
    expect(await alerts(a)).toHaveLength(1);
    expect(await covers(a, a.keys[0])).toBeNull();
    await fail(a, a.keys[0], 4);
    await scanAnomalies(app);
    expect(await alerts(a)).toHaveLength(1);
    await fail(a, a.keys[0], 1);
    await scanAnomalies(app);
    expect(await alerts(a)).toHaveLength(2);
    expect((await switches(a)).map((s) => `${s.actor_kind}:${s.state}`)).toEqual([
      "system:on",
      "user:off",
      "system:on",
    ]);
  });

  it("failure_burst: alert only when auto_switch is off; nothing when the rule is disabled; no second switch over a person's", async () => {
    const [a, b] = await pair();
    await set(a, { failureBurst: { enabled: true, threshold: 3, autoSwitch: false } });
    await set(b, { failureBurst: { enabled: false, threshold: 3, autoSwitch: true } });
    await fail(a, a.keys[0], 3);
    await fail(b, b.keys[0], 3);
    await scanAnomalies(app);
    await scanAnomalies(app);
    expect(await alerts(a)).toMatchObject([
      { rule: "failure_burst", observed: 3, threshold: 3, kill_switch_id: null },
    ]);
    expect(await switches(a)).toEqual([]);
    expect(await covers(a, a.keys[0])).toBeNull();
    expect(await alerts(b)).toEqual([]);
    expect(await switches(b)).toEqual([]);

    // Key 2 of A: a person's switch is already on when the burst is seen.
    await set(a, { failureBurst: { enabled: true, threshold: 3, autoSwitch: true } });
    const started = [];
    for (let i = 0; i < 3; i++) started.push(await startDelegated(app, a, a.keys[1]));
    await setKillSwitch(app, a.org, {
      userId: a.user,
      scope: "api_key",
      apiKeyId: a.keys[1],
      state: "on",
      reason: "stopping it myself",
    });
    for (const s of started) await reportDelegated(app, s, "failed");
    await scanAnomalies(app);
    await scanAnomalies(app);
    const mine = (await alerts(a)).filter((x) => x.api_key_id === a.keys[1]);
    expect(mine).toMatchObject([{ rule: "failure_burst", kill_switch_id: null }]);
    expect((await switches(a)).filter((s) => s.api_key_id === a.keys[1])).toMatchObject([
      { actor_kind: "user", state: "on" },
    ]);
  });

  it("spend_rate: exact threshold; alert only by default; the org switch after a person opts in", async () => {
    const [a, b] = await pair();
    // Half of the limit held in the window: at the threshold. One micro-unit less: below it.
    await startDelegated(app, a, a.keys[0], { cap: LIMIT / 2n });
    await startDelegated(app, b, b.keys[0], { cap: LIMIT / 2n - 1n });
    await scanAnomalies(app);
    await scanAnomalies(app);
    expect(await alerts(a)).toEqual([
      {
        rule: "spend_rate",
        api_key_id: null,
        budget_id: a.budget,
        observed: 50,
        threshold: 50,
        observed_micros: "500000",
        limit_micros: "1000000",
        kill_switch_id: null,
      },
    ]);
    expect(await switches(a)).toEqual([]);
    expect(await covers(a, a.keys[0])).toBeNull();
    expect(await alerts(b)).toEqual([]);

    await set(a, { spendRate: { enabled: true, threshold: 50, autoSwitch: true } });
    await set(b, { spendRate: { enabled: true, threshold: 50, autoSwitch: true } });
    await Promise.all([scanAnomalies(app), scanAnomalies(app)]);
    await scanAnomalies(app);
    const sw = await switches(a);
    expect(sw).toMatchObject([
      {
        scope: "org",
        api_key_id: null,
        state: "on",
        actor_kind: "system",
        reason: "anomaly:spend_rate",
      },
    ]);
    expect((await alerts(a)).map((x) => x.kill_switch_id)).toEqual([null, sw[0]?.id]);
    expect(await covers(a, a.keys[1])).toBe("org");
    expect(await covers(b, b.keys[0])).toBeNull();
    expect(await switches(b)).toEqual([]);

    // The account lock is written over the automatic switch, and an unlock restores it.
    await pgx.admin.execute(sql`select * from lock_account(${a.org}::uuid, 'ops', 'abuse report')`);
    await pgx.admin.execute(sql`select * from unlock_account(${a.org}::uuid, 'ops', 'cleared')`);
    expect((await switches(a)).map((s) => `${s.actor_kind}:${s.state}`)).toEqual([
      "system:on",
      "operator:on",
      "operator:off",
      "system:on",
    ]);
    // Only a person of the org turns it off; the old spend does not turn it on again.
    await setKillSwitch(app, a.org, {
      userId: a.user,
      scope: "org",
      apiKeyId: null,
      state: "off",
      reason: "expected spend",
    });
    await scanAnomalies(app);
    expect(await covers(a, a.keys[0])).toBeNull();
    expect(await alerts(a)).toHaveLength(2);
  });

  it("one org that fails keeps nothing of its own and takes nothing from the others", async () => {
    const [a, b] = await pair();
    for (const t of [a, b])
      await set(t, { failureBurst: { enabled: true, threshold: 2, autoSwitch: true } });
    await fail(a, a.keys[0], 2);
    await fail(b, b.keys[0], 2);
    // A (scanned first: its id is the older one) cannot write its alert.
    await pgx.admin.execute(
      sql.raw(`create function test_alert_boom() returns trigger language plpgsql as $$
               begin
                 if NEW.org_id = '${a.org}' then raise exception 'boom'; end if;
                 return NEW;
               end $$;
               create trigger test_alert_boom before insert on anomaly_alerts
                 for each row execute function test_alert_boom()`),
    );
    const scan = await scanAnomalies(app);
    await pgx.admin.execute(
      sql.raw("drop trigger test_alert_boom on anomaly_alerts; drop function test_alert_boom()"),
    );
    expect(scan.failedOrgs).toEqual([a.org]);
    expect(await alerts(a)).toEqual([]);
    expect(await switches(a)).toEqual([]);
    expect(await alerts(b)).toMatchObject([{ rule: "failure_burst", observed: 2 }]);
    expect(await covers(b, b.keys[0])).toBe("api_key");
    // The next scan, with the fault gone, catches A up.
    expect((await scanAnomalies(app)).failedOrgs).toEqual([]);
    expect(await covers(a, a.keys[0])).toBe("api_key");
  });

  it("what is older than the rule's window does not count", async () => {
    const [a, b] = await pair();
    await fail(a, a.keys[0], 5);
    await startDelegated(app, b, b.keys[0], { cap: LIMIT / 2n });
    // The owner moves the rows into the past (triggers off: both tables refuse it otherwise).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update action_events set recorded_at = recorded_at - interval '16 minutes' where org_id = ${a.org}`,
      );
      await tx.execute(
        sql`update cost_reservations set created_at = created_at - interval '61 minutes' where org_id = ${b.org}`,
      );
    });
    await scanAnomalies(app);
    expect(await alerts(a)).toEqual([]);
    expect(await switches(a)).toEqual([]);
    expect(await alerts(b)).toEqual([]);
    // One more bad end inside the window is one, not six.
    await fail(a, a.keys[0], 1);
    await scanAnomalies(app);
    expect(await alerts(a)).toEqual([]);
  });

  it("overage: an alert, never a switch", async () => {
    const [a, b] = await pair();
    const s = await startDelegated(app, a, a.keys[0], { cap: 1_000n });
    await reportDelegated(app, s, "succeeded", {
      state: "reported",
      items: [{ provider: "openai", providerRequestId: "req-over-1", amountMicros: "1500" }],
    });
    const ok = await startDelegated(app, b, b.keys[0], { cap: 1_000n });
    await reportDelegated(app, ok, "succeeded", {
      state: "reported",
      items: [{ provider: "openai", providerRequestId: "req-over-1", amountMicros: "900" }],
    });
    // An org another scan is evaluating (its anomaly lock is held) is skipped, not evaluated twice.
    await pgx.admin.execute(
      sql`insert into anomaly_locks (org_id) values (${a.org}) on conflict do nothing`,
    );
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from anomaly_locks where org_id = ${a.org} for update`);
      await scanAnomalies(app);
      expect(await alerts(a)).toEqual([]);
    });
    await scanAnomalies(app);
    await scanAnomalies(app);
    expect(await alerts(a)).toEqual([
      {
        rule: "overage",
        api_key_id: null,
        budget_id: a.budget,
        observed: 1,
        threshold: 1,
        observed_micros: null,
        limit_micros: null,
        kill_switch_id: null,
      },
    ]);
    expect(await switches(a)).toEqual([]);
    expect(await alerts(b)).toEqual([]);
  });

  it("settings: only a person of the org sets them; defaults, events and the reads", async () => {
    const [a, b] = await pair();
    expect(await withOrg(app, a.org, readAnomalySettings)).toEqual({
      ...ANOMALY_DEFAULTS,
      source: "default",
      updatedAt: null,
    });
    const saved = await set(a, { spendRate: { enabled: true, threshold: 20, autoSwitch: true } });
    expect(saved).toMatchObject({ source: "set", spendRate: { threshold: 20, autoSwitch: true } });
    expect(await withOrg(app, a.org, readAnomalySettings)).toEqual(saved);
    expect((await withOrg(app, b.org, readAnomalySettings)).source).toBe("default");
    // B's user in A's session, and no user at all (an agent key has none).
    await expect(set(a, {}, b.user)).rejects.toMatchObject({ code: "forbidden" });
    await expect(set(a, {}, a.agent)).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      set(a, { spendRate: { enabled: true, threshold: 0, autoSwitch: false } }),
    ).rejects.toThrow(/out of range/);
    await expect(
      set(a, { failureBurst: { enabled: true, threshold: 1001, autoSwitch: false } }),
    ).rejects.toThrow(/out of range/);
    const events = await queryRows<{ actor_user_id: string; t: number }>(
      pgx.admin,
      sql`select actor_user_id, (settings->>'spend_rate_threshold')::int as t
            from anomaly_settings_events where org_id = ${a.org}`,
    );
    expect(events).toEqual([{ actor_user_id: a.user, t: 20 }]);
    // Tenant isolation of the three tables.
    for (const table of ["anomaly_settings", "anomaly_settings_events"]) {
      const rows = await withOrg(app, b.org, (tx) =>
        queryRows<{ org_id: string }>(tx, sql`select org_id from ${sql.identifier(table)}`),
      );
      expect(rows.every((r) => r.org_id === b.org)).toBe(true);
    }
  });

  it("guards: no runtime write, system rows only as the rule allows, append-only, tenant-only reads", async () => {
    const [a, b] = await pair();
    await set(a, { failureBurst: { enabled: true, threshold: 1, autoSwitch: true } });
    await fail(a, a.keys[0], 1);
    await fail(a, a.keys[1], 1);
    await scanAnomalies(app);
    expect(await alerts(a)).toHaveLength(2);

    const asA = (q: ReturnType<typeof sql>) => withOrg(app, a.org, (tx) => tx.execute(q));
    await expectDbError(
      asA(sql`insert into anomaly_alerts (id, org_id, rule, api_key_id, window_start, window_end, observed, threshold)
              values (gen_random_uuid(), ${a.org}, 'failure_burst', ${a.keys[0]}, now() - interval '1 minute', now(), 1, 1)`),
      /permission denied/,
    );
    await expectDbError(
      asA(sql`update anomaly_settings set failure_burst_enabled = false`),
      /permission denied/,
    );
    await expectDbError(
      asA(sql`insert into anomaly_settings (org_id) values (${a.org})`),
      /permission denied/,
    );
    await expectDbError(
      asA(sql`insert into kill_switches (id, scope, org_id, state, actor_kind, actor_label, reason)
              values (gen_random_uuid(), 'org', ${a.org}, 'on', 'system', 'anomaly', 'anomaly:spend_rate')`),
      /permission denied/,
    );
    const granted = await queryRows<{ proname: string; ok: boolean }>(
      app,
      sql`select proname, has_function_privilege(oid, 'execute') as ok from pg_proc
           where proname in ('scan_org_anomalies', 'record_anomaly', 'scan_anomalies',
                             'set_anomaly_settings', 'stamp_anomaly_settings_event')
           order by proname`,
    );
    expect(granted).toEqual([
      { proname: "record_anomaly", ok: false },
      { proname: "scan_anomalies", ok: true },
      { proname: "scan_org_anomalies", ok: false },
      { proname: "set_anomaly_settings", ok: true },
      { proname: "stamp_anomaly_settings_event", ok: false },
    ]);

    // The owner itself cannot write a system row outside its shape.
    const sys = (over: Record<string, string | null>) => {
      const v = {
        scope: "org",
        org: a.org,
        key: null as string | null,
        state: "on",
        user: null as string | null,
        label: "anomaly",
        reason: "anomaly:spend_rate",
        ...over,
      };
      return pgx.admin.execute(
        sql`insert into kill_switches (id, scope, org_id, api_key_id, state, actor_kind, actor_user_id, actor_label, reason)
            values (gen_random_uuid(), ${v.scope}, ${v.org}::uuid, ${v.key}::uuid, ${v.state}, 'system', ${v.user}::uuid, ${v.label}, ${v.reason})`,
      );
    };
    await expectDbError(sys({ state: "off" }), /kill_switches_actor_shape/);
    await expectDbError(sys({ scope: "global", org: null }), /kill_switches_scope_shape/);
    await expectDbError(sys({ user: a.user }), /kill_switches_actor_shape/);
    await expectDbError(sys({ label: "ops" }), /kill_switches_actor_shape/);
    await expectDbError(sys({ reason: "because" }), /kill_switches_actor_shape/);
    // An alert cannot name another org's key, budget or switch.
    await expectDbError(
      pgx.admin.execute(
        sql`insert into anomaly_alerts (id, org_id, rule, api_key_id, window_start, window_end, observed, threshold)
            values (gen_random_uuid(), ${b.org}, 'failure_burst', ${a.keys[0]}, now() - interval '1 minute', now(), 1, 1)`,
      ),
      /api_key_id/,
    );
    const [sw] = await switches(a);
    await expectDbError(
      pgx.admin.execute(
        sql`insert into anomaly_alerts (id, org_id, rule, api_key_id, window_start, window_end, observed, threshold, kill_switch_id)
            values (gen_random_uuid(), ${b.org}, 'failure_burst', ${b.keys[0]}, now() - interval '1 minute', now(), 1, 1, ${sw?.id ?? ""}::uuid)`,
      ),
      /kill_switch_id/,
    );
    for (const table of ["anomaly_alerts", "anomaly_settings_events"]) {
      await expectDbError(
        pgx.admin.execute(sql`update ${sql.identifier(table)} set org_id = org_id`),
        /append-only/,
      );
      await expectDbError(
        pgx.admin.execute(sql`delete from ${sql.identifier(table)}`),
        /append-only/,
      );
      await expectDbError(pgx.admin.execute(sql`truncate ${sql.identifier(table)}`), /append-only/);
    }

    // Reads: A sees its two alerts, newest first, with `more`; B sees none of them.
    const first = await withOrg(app, a.org, (tx) => listAnomalyAlerts(tx, 1));
    expect(first.more).toBe(true);
    expect(first.alerts).toMatchObject([
      { rule: "failure_burst", switchScope: "api_key", currency: null },
    ]);
    const all = await withOrg(app, a.org, (tx) => listAnomalyAlerts(tx));
    expect(all.more).toBe(false);
    expect(all.alerts.map((x) => x.apiKeyId).sort()).toEqual([...a.keys].sort());
    expect(await withOrg(app, b.org, (tx) => listAnomalyAlerts(tx))).toEqual({
      alerts: [],
      more: false,
    });
    const raw = await withOrg(app, b.org, (tx) =>
      queryRows<{ org_id: string }>(tx, sql`select org_id from anomaly_alerts`),
    );
    expect(raw).toEqual([]);
  });
});
