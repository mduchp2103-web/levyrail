// REAL POSTGRES, F3 §2, §4, §6 (docs/debut/f3-whitelabel-report-spec.md; docs/api-spec-v1.md
// §4.12): `GET /v1/report` under role levyrail_app. Two tenants (A, B), each with its own site,
// agent, user, session, budget and keys. Delegated actions are written as the product writes them
// (operation and hold), reported through the database function, settled through the API.
import { randomUUID } from "node:crypto";
import { loadTokenKeys } from "@levyrail/actions-core";
import { MonthlyReport } from "@levyrail/contracts/api";
import { type ApiKeyScope, createApiKey, insertPolicyVersion, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const PATH = "/v1/report";
const NOW = new Date();
const month = (d: Date) => d.toISOString().slice(0, 7);
const THIS = month(NOW);
const LAST = month(new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - 1, 15)));
const used = (micros: string, id: string) =>
  ({ state: "reported", items: [{ provider: "acme", providerRequestId: id, amountMicros: micros }] }) as const; // prettier-ignore

interface Person {
  cookie: string;
  csrf: string;
}

describePg("monthly report route (F3 §4, real Postgres)", () => {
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
      tokenKeys: loadTokenKeys({
        LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 1).toString("base64url")}`,
        LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
      }),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant): Promise<Person> => {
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
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  };
  const pair = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `MrA${k}`, 100_000_000n);
    const b = await delegatedTenant(pgx, `MrB${k}`, 100_000_000n);
    return { a, b, pa: await signIn(a), pb: await signIn(b) };
  };
  const key = async (t: DelegatedTenant, scopes: ApiKeyScope[], agent: boolean) =>
    (
      await createApiKey(pgx.admin, t.org, scopes, {
        pepper: PEPPER,
        ...(agent ? { agentId: t.agent } : { userId: t.user }),
      })
    ).key;
  const get = (p: Person, query: string, on = app) =>
    on.request(`${PATH}${query}`, { headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf } });
  const report = async (p: Person, m = THIS) => {
    const r = await get(p, `?month=${m}`);
    expect(r.status).toBe(200);
    return MonthlyReport.parse(await r.json());
  };
  const problemOf = async (r: Response) => {
    const text = await r.text();
    return { status: r.status, code: (JSON.parse(text) as { code?: string }).code, text };
  };

  const agentKey = (t: DelegatedTenant) => key(t, ["actions:write", "actions:read"], true);
  const doc = (rules: unknown[]) => ({
    schema: "levyrail.policy.v1",
    default: "REQUIRE_APPROVAL",
    rules,
  });
  const publish = (t: DelegatedTenant, document: Record<string, unknown>) =>
    withOrg(pgx.app, t.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: t.org,
        document,
        documentHash: hex(JSON.stringify(document)),
        createdByUserId: t.user,
      }),
    );
  const human = (t: DelegatedTenant) =>
    key(t, ["approvals:decide", "actions:read", "receipts:read"], false);
  const proposed = async (agent: string, type: string) => {
    const r = await call(
      app,
      "POST",
      "/v1/actions",
      agent,
      {
        type,
        payload: { to: "ops", text: "hello" },
        estimate: { amount_micros: "1000", currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      `k-${randomUUID()}`,
    );
    expect(r.status).toBe(201);
    return (await r.json()) as { action_id: string; snapshot_hash: string };
  };
  const receiptTotal = async (t: DelegatedTenant, id: string) => {
    const r = await call(app, "GET", `/v1/actions/${id}/receipt`, await human(t));
    expect(r.status).toBe(200);
    const body = (await r.json()) as { cost: { total: { state: string; amount_micros?: string } } };
    return body.cost.total;
  };

  it("counts the month as the ledger has it, cost per currency, and never a pending amount", async () => {
    const { a, b, pa, pb } = await pair();
    const s1 = await startDelegated(pgx.app, a, a.keys[0]);
    await reportDelegated(pgx.app, s1, "succeeded", used("300", "r1"));
    const s2 = await startDelegated(pgx.app, a, a.keys[0]);
    await reportDelegated(pgx.app, s2, "succeeded"); // cost not reported: still held
    const s3 = await startDelegated(pgx.app, a, a.keys[1], { token: false });
    const s4 = await startDelegated(pgx.app, a, a.keys[0]);
    await reportDelegated(pgx.app, s4, "unknown");
    const sb = await startDelegated(pgx.app, b, b.keys[0]);
    await reportDelegated(pgx.app, sb, "succeeded", used("7", "r1"));
    // A person settles the UNKNOWN end; the note must never come back.
    const settled = await call(app, "POST", `/v1/actions/${s4.action}/resolution`, await human(a), {
      resolution: "confirmed_not_written",
      note: "SETTLENOTE call from Ann",
    });
    expect(settled.status).toBe(200);
    const ka = await agentKey(a);
    const waiting = await proposed(ka, "custom.send_note");
    const refused = await proposed(ka, "custom.send_note");
    const no = await call(
      app,
      "POST",
      `/v1/approvals/${refused.action_id}/decision`,
      await human(a),
      {
        decision: "reject",
        snapshot_hash: refused.snapshot_hash,
      },
    );
    expect(no.status).toBe(201);
    await publish(
      a,
      doc([{ id: "deny-blocked", effect: "DENY", when: { action_type: ["custom.blocked"] } }]),
    );
    const denied = await proposed(ka, "custom.blocked");

    const out = await report(pa);
    expect(out.month).toBe(THIS);
    expect(out.totals).toEqual({
      proposed: 7,
      approved_by_person: 4,
      refused_by_person: 1,
      refused_by_policy: 1,
      succeeded: 2,
      failed: 1,
      unknown: 0,
      in_progress: 2, // s3 (approved, not started) and the one that waits
      succeeded_by_evidence: { verified: 0, observed: 0, self_reported: 2 },
    });
    // One figure is known; s2, s3, s4 and the waiting one are still held: a count, not an amount.
    expect(out.cost).toEqual([
      {
        currency: "USD",
        metered_micros: "300",
        self_reported_micros: "300",
        measured_micros: "0",
        reconciled_micros: "0",
        pending_actions: 4,
      },
    ]);
    expect(
      out.rows.map((r) => [
        r.action_id,
        r.policy_decision,
        r.approval,
        r.outcome,
        r.settled_by_customer,
        r.cost,
      ]),
    ).toEqual([
      [
        denied.action_id,
        "DENY",
        null,
        null,
        false,
        { state: "not_applicable", amount: null, self_reported_micros: null },
      ],
      [
        refused.action_id,
        "REQUIRE_APPROVAL",
        "refused",
        null,
        false,
        { state: "not_applicable", amount: null, self_reported_micros: null },
      ],
      [
        waiting.action_id,
        "REQUIRE_APPROVAL",
        "waiting",
        null,
        false,
        { state: "pending", amount: null, self_reported_micros: null },
      ],
      [
        s4.action,
        "REQUIRE_APPROVAL",
        "approved",
        "FAILED",
        true,
        { state: "pending", amount: null, self_reported_micros: null },
      ],
      [
        s3.action,
        "REQUIRE_APPROVAL",
        "approved",
        null,
        false,
        { state: "pending", amount: null, self_reported_micros: null },
      ],
      [
        s2.action,
        "REQUIRE_APPROVAL",
        "approved",
        "SUCCEEDED",
        false,
        { state: "pending", amount: null, self_reported_micros: null },
      ],
      [
        s1.action,
        "REQUIRE_APPROVAL",
        "approved",
        "SUCCEEDED",
        false,
        {
          state: "metered",
          amount: { amount_micros: "300", currency: "USD" },
          self_reported_micros: "300",
        },
      ],
    ]);
    expect(out.rows.map((r) => [r.type, r.agent_name, r.evidence_level]).at(-1)).toEqual([
      "http.request",
      "writer",
      "self_reported",
    ]);
    expect(out.x402_payments).toEqual([]);
    expect(out.more).toBe(false);
    const text = JSON.stringify(out);
    expect(text).not.toContain("SETTLENOTE");
    expect(text).not.toContain("hello");
    for (const id of [sb.action, b.org]) expect(text).not.toContain(id);

    // The current month carries the budget exactly as GET /v1/budget answers it.
    const budget = await call(app, "GET", "/v1/budget", await human(a));
    expect(out.budget).toEqual(await budget.json());

    const forB = await report(pb);
    expect(forB.rows.map((r) => r.action_id)).toEqual([sb.action]);
    expect(forB.cost).toEqual([
      {
        currency: "USD",
        metered_micros: "7",
        self_reported_micros: "7",
        measured_micros: "0",
        reconciled_micros: "0",
        pending_actions: 0,
      },
    ]);
    expect(forB.totals.proposed).toBe(1);
  });

  it("the rows and the total equal the receipts, for actions made through the API only", async () => {
    const { a, b, pa } = await pair();
    const allow = doc([
      { id: "allow-custom", effect: "ALLOW", when: { action_type: ["custom.*"] } },
    ]);
    await publish(a, allow);
    await publish(b, allow);
    const ka = await agentKey(a);
    const run = async (agent: string, cost: unknown) => {
      const p = await proposed(agent, "custom.send_note");
      const tk = await call(app, "POST", `/v1/actions/${p.action_id}/execution-token`, agent, {}, `t-${randomUUID()}`); // prettier-ignore
      expect(tk.status).toBe(201);
      const { execution_token } = (await tk.json()) as { execution_token: string };
      if (cost !== null) {
        const r = await call(app, "POST", `/v1/actions/${p.action_id}/result`, agent, { execution_token, outcome: "succeeded", cost }, `r-${randomUUID()}`); // prettier-ignore
        expect(r.status).toBe(201);
      }
      return p.action_id;
    };
    const item = (id: string, amount: string) => ({ provider_id: "acme-mail", provider_request_id: id, amount_micros: amount }); // prettier-ignore
    const two = await run(ka, { state: "reported", items: [item("q1", "120"), item("q2", "35")] });
    const one = await run(ka, { state: "reported", items: [item("q3", "40")] });
    const none = await run(ka, { state: "reported", items: [] }); // reported: nothing was spent
    const unknown = await run(ka, { state: "unknown" });
    const open = await run(ka, null);
    await run(await agentKey(b), { state: "reported", items: [item("q1", "9000")] });

    const out = await report(pa);
    expect(out.rows.map((r) => [r.action_id, r.cost.state, r.cost.amount?.amount_micros])).toEqual([
      [open, "pending", undefined],
      [unknown, "pending", undefined],
      [none, "metered", "0"],
      [one, "metered", "40"],
      [two, "metered", "155"],
    ]);
    expect(out.cost).toEqual([
      {
        currency: "USD",
        metered_micros: "195",
        self_reported_micros: "195",
        measured_micros: "0",
        reconciled_micros: "0",
        pending_actions: 2,
      },
    ]);
    let sum = 0n;
    for (const r of out.rows) {
      const total = await receiptTotal(a, r.action_id);
      if (r.cost.state === "pending") expect(total.state).toBe("pending");
      else {
        expect(total).toMatchObject({
          state: "known",
          amount_micros: r.cost.amount?.amount_micros,
        });
        sum += BigInt(r.cost.amount?.amount_micros ?? "x");
      }
    }
    expect(sum.toString()).toBe(out.cost[0]?.metered_micros);
  });

  it("an action belongs to the month it was proposed in, its cost with it; a past month has no budget", async () => {
    const { a, b, pa, pb } = await pair();
    const old = await startDelegated(pgx.app, a, a.keys[0]);
    const now = await startDelegated(pgx.app, a, a.keys[0]);
    const other = await startDelegated(pgx.app, b, b.keys[0]);
    for (const s of [old, other]) {
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update actions set created_at = ${`${LAST}-15T12:00:00Z`}::timestamptz where id = ${s.action}::uuid`,
        );
      });
    }
    // Reported today, for an action of last month: the cost is last month's.
    await reportDelegated(pgx.app, old, "succeeded", used("450", "r1"));
    await reportDelegated(pgx.app, now, "succeeded", used("20", "r2"));
    const last = await report(pa, LAST);
    expect([last.month, last.budget]).toEqual([LAST, null]);
    expect(last.rows.map((r) => r.action_id)).toEqual([old.action]);
    expect(last.cost).toEqual([
      {
        currency: "USD",
        metered_micros: "450",
        self_reported_micros: "450",
        measured_micros: "0",
        reconciled_micros: "0",
        pending_actions: 0,
      },
    ]);
    const current = await report(pa);
    expect(current.rows.map((r) => r.action_id)).toEqual([now.action]);
    expect(current.cost[0]?.metered_micros).toBe("20");
    expect(current.budget?.spent_micros).toBe("470");
    expect((await report(pb, LAST)).rows.map((r) => r.action_id)).toEqual([other.action]);
    // A month with nothing: zeros and no cost line, never a made-up one.
    const empty = await report(pa, "2020-01");
    expect([empty.totals.proposed, empty.cost, empty.rows, empty.more]).toEqual([0, [], [], false]);
  });

  it("the query is closed: one month as YYYY-MM and nothing else", async () => {
    const { pa } = await pair();
    const bad = ["", "?month=2026-13", "?month=2026-1", "?month=202612", `?month=${THIS}&month=${LAST}`,
      `?month=${THIS}&org_id=x`, "?month="]; // prettier-ignore
    for (const q of bad) {
      const r = await problemOf(await get(pa, q));
      expect([q, r.status, r.code]).toEqual([q, 400, "validation_failed"]);
    }
  });

  it("a key is refused, a session needs the CSRF header, and without sessions nobody gets in", async () => {
    const { a, pa } = await pair();
    const q = `${PATH}?month=${THIS}`;
    const byAgent = await problemOf(await call(app, "GET", q, await agentKey(a)));
    expect([byAgent.status, byAgent.code]).toEqual([403, "wrong_principal_kind"]);
    const byHuman = await problemOf(await call(app, "GET", q, await human(a)));
    expect([byHuman.status, byHuman.code]).toEqual([403, "session_required"]);
    expect((await call(app, "GET", q, "lr_test_nope_nope")).status).toBe(401);
    expect((await app.request(q)).status).toBe(401);
    const noCsrf = await problemOf(await app.request(q, { headers: { Cookie: pa.cookie } }));
    expect([noCsrf.status, noCsrf.code]).toEqual([403, "csrf_failed"]);
    const bare = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
    });
    expect((await get(pa, `?month=${THIS}`, bare)).status).toBe(401);
  });

  it("shows 500 rows and says more exist; the totals still count every action", async () => {
    const { a, b, pa, pb } = await pair();
    for (const t of [a, b]) {
      await pgx.admin.execute(sql`
        with made as (
          insert into actions (id, org_id, type, agent_id, api_key_id, idempotency_key, fingerprint,
                               target_kind, execution_mode, snapshot_schema, snapshot_hash, expires_at)
          select gen_random_uuid(), ${t.org}::uuid, 'http.request', ${t.agent}::uuid, ${t.keys[0]}::uuid, 'bulk-' || g,
                 ${"f".repeat(64)}, 'generic', 'delegated', 'levyrail.action.v1', ${"e".repeat(64)},
                 now() + interval '1 hour'
          from generate_series(1, ${t === a ? 501 : 3}) g
          returning id, org_id
        ), ops as (
          insert into model_operations (id, org_id, kind, action_id, currency, cost_cap_micros)
          select gen_random_uuid(), org_id, 'action', id, 'USD', 10 from made returning id, org_id
        )
        insert into cost_reservations (id, org_id, budget_id, operation_id, amount_micros, expires_at)
        select gen_random_uuid(), org_id, ${t.budget}::uuid, id, 10, now() + interval '1 hour' from ops`);
    }
    const out = await report(pa);
    expect([out.rows.length, out.more, out.totals.proposed]).toEqual([500, true, 501]);
    expect(out.cost).toEqual([
      {
        currency: "USD",
        metered_micros: "0",
        self_reported_micros: "0",
        measured_micros: "0",
        reconciled_micros: "0",
        pending_actions: 501,
      },
    ]);
    const forB = await report(pb);
    expect([forB.rows.length, forB.more, forB.totals.proposed]).toEqual([3, false, 3]);
  });
});
