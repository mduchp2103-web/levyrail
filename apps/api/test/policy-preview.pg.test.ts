// REAL POSTGRES, F5 §2, §5, §6 (docs/debut/f5-sandbox-replay-spec.md; docs/api-spec-v1.md §4.5a):
// `POST /v1/policy/preview` under role levyrail_app. Two tenants (A, B), each with its own site,
// agent, user, session, budget and keys. Actions are proposed through the API where the product
// can make them; a managed CMS action and an action without a snapshot come from the fixtures.
import { randomUUID } from "node:crypto";
import { PolicyPreviewResponse } from "@levyrail/contracts/api";
import { type ApiKeyScope, createApiKey, insertPolicyVersion, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { action, hex, workflow } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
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
import { awaitSafeWindow } from "./auth/window-guard.js";

const SECRET = "s".repeat(40);
const PATH = "/v1/policy/preview";
const doc = (rules: unknown[], fallback = "REQUIRE_APPROVAL") => ({
  schema: "levyrail.policy.v1",
  default: fallback,
  rules,
});
const ALLOW_CUSTOM = { id: "allow-custom", effect: "ALLOW", when: { action_type: ["custom.*"] } };
const DRAFT = doc([
  { id: "allow-note", effect: "ALLOW", when: { action_type: ["custom.send_note"] } },
  { id: "deny-cms", effect: "DENY", when: { action_type: ["cms.publish_post"] } },
]);

interface Person {
  cookie: string;
  csrf: string;
}

describePg("policy preview route (F5 §2, real Postgres)", () => {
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
    const a = await delegatedTenant(pgx, `PpA${k}`, 100_000_000n);
    const b = await delegatedTenant(pgx, `PpB${k}`, 100_000_000n);
    return { a, b, pa: await signIn(a), pb: await signIn(b) };
  };
  const key = async (t: DelegatedTenant, scopes: ApiKeyScope[], agent: boolean) =>
    (
      await createApiKey(pgx.admin, t.org, scopes, {
        pepper: PEPPER,
        ...(agent ? { agentId: t.agent } : { userId: t.user }),
      })
    ).key;
  const send = (p: Person, body: unknown, on = app) =>
    on.request(PATH, {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const preview = async (p: Person, document: unknown, days: 7 | 30 = 7) => {
    const r = await send(p, { document, period_days: days });
    expect(r.status).toBe(200);
    return PolicyPreviewResponse.parse(await r.json());
  };
  const problemOf = async (r: Response) => {
    const text = await r.text();
    return { status: r.status, code: (JSON.parse(text) as { code?: string }).code, text };
  };
  /** A delegated proposal through the API: the action, its snapshot, its decision and its hold. */
  const propose = async (agentKey: string, type: string): Promise<string> => {
    const r = await call(
      app,
      "POST",
      "/v1/actions",
      agentKey,
      {
        type,
        payload: { to: "ops", text: "hello" },
        estimate: { amount_micros: "1000", currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      `k-${randomUUID()}`,
    );
    expect(r.status).toBe(201);
    return ((await r.json()) as { action_id: string }).action_id;
  };
  const publish = (t: DelegatedTenant, document: unknown) =>
    withOrg(pgx.app, t.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: t.org,
        document: document as Record<string, unknown>,
        documentHash: hex(JSON.stringify(document)),
        createdByUserId: t.user,
      }),
    );
  const agentKey = (t: DelegatedTenant) => key(t, ["actions:write", "actions:read"], true);
  /** Moves an action's creation into the past; only the test's superuser can. */
  const age = (id: string, days: number) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set created_at = now() - make_interval(days => ${days}) where id = ${id}::uuid`,
      );
    });
  /** Row counts of everything a preview could wrongly touch, per org. */
  const footprint = (t: DelegatedTenant) =>
    queryRows<Record<string, string>>(
      pgx.admin,
      sql`select
        (select count(*) from actions where org_id = ${t.org}::uuid)::text as actions,
        (select count(*) from action_events where org_id = ${t.org}::uuid)::text as events,
        (select count(*) from action_snapshots where org_id = ${t.org}::uuid)::text as snapshots,
        (select count(*) from approvals where org_id = ${t.org}::uuid)::text as approvals,
        (select count(*) from policies where org_id = ${t.org}::uuid)::text as policies,
        (select count(*) from jobs where org_id = ${t.org}::uuid)::text as jobs,
        (select count(*) from model_operations where org_id = ${t.org}::uuid)::text as operations,
        (select count(*) from cost_reservations where org_id = ${t.org}::uuid)::text as holds,
        (select coalesce(sum(amount_micros), 0) from cost_reservations where org_id = ${t.org}::uuid)::text as reserved`,
    ).then((r) => r[0]);

  /** A's ledger: two decisions "then", a managed action and one without a snapshot. */
  const ledger = async (a: DelegatedTenant, b: DelegatedTenant) => {
    const ka = await agentKey(a);
    const kb = await agentKey(b);
    // Before A has a policy: the three below are REQUIRE_APPROVAL with no version.
    const a1 = await propose(ka, "custom.send_note");
    const w = await withOrg(pgx.app, a.org, (tx) => workflow(tx, a, `w-${randomUUID()}`));
    const a2 = (await withOrg(pgx.app, a.org, (tx) => action(tx, a, w, `m-${randomUUID()}`))).id;
    const a3 = (await startDelegated(pgx.app, a, a.keys[0], { token: false })).action;
    await publish(a, doc([ALLOW_CUSTOM]));
    const a4 = await propose(ka, "custom.send_note"); // ALLOW by A's version 1
    const a5 = await propose(ka, "custom.other_thing"); // ALLOW by A's version 1
    const b1 = await propose(kb, "custom.send_note");
    const b2 = (await startDelegated(pgx.app, b, b.keys[0], { token: false })).action;
    return { a1, a2, a3, a4, a5, b1, b2 };
  };

  it("compares then and draft per action, newest first, for the session's org only", async () => {
    const { a, b, pa, pb } = await pair();
    const { a1, a2, a3, a4, a5, b1, b2 } = await ledger(a, b);
    const before = [await footprint(a), await footprint(b)];

    const out = await preview(pa, DRAFT);
    expect(
      out.data.map((r) => [
        r.action_id,
        r.type,
        r.decision_then,
        r.decision_draft,
        r.matched_rule_ids,
      ]),
    ).toEqual([
      [a5, "custom.other_thing", "ALLOW", "REQUIRE_APPROVAL", []],
      [a4, "custom.send_note", "ALLOW", "ALLOW", ["allow-note"]],
      [a3, "http.request", "REQUIRE_APPROVAL", "unreadable", []],
      [a2, "cms.publish_post", "REQUIRE_APPROVAL", "DENY", ["deny-cms"]],
      [a1, "custom.send_note", "REQUIRE_APPROVAL", "ALLOW", ["allow-note"]],
    ]);
    expect(out.totals).toEqual([
      { then: "ALLOW", draft: "ALLOW", count: 1 },
      { then: "ALLOW", draft: "REQUIRE_APPROVAL", count: 1 },
      { then: "REQUIRE_APPROVAL", draft: "ALLOW", count: 1 },
      { then: "REQUIRE_APPROVAL", draft: "DENY", count: 1 },
      { then: "REQUIRE_APPROVAL", draft: "unreadable", count: 1 },
    ]);
    // Three needed a person then (a1, a2, a3), one would under the draft (a5).
    expect(out.require_approval_net).toBe(-2);
    expect(out.more).toBe(false);

    // B sends the same draft and sees its own two actions, none of A's.
    const forB = await preview(pb, DRAFT);
    expect(forB.data.map((r) => [r.action_id, r.decision_then, r.decision_draft])).toEqual([
      [b2, "REQUIRE_APPROVAL", "unreadable"],
      [b1, "REQUIRE_APPROVAL", "ALLOW"],
    ]);
    expect(forB.require_approval_net).toBe(-2);
    const text = JSON.stringify(out);
    for (const id of [b1, b2, b.org]) expect(text).not.toContain(id);
    // No payload text in the answer: ids and decisions only.
    expect(text).not.toContain("hello");

    // A preview is a read: nothing of either tenant moved, and A's active policy is still version 1.
    expect([await footprint(a), await footprint(b)]).toEqual(before);
    const buckets = await queryRows<{ bucket: string; count: number }>(
      pgx.admin,
      sql`select bucket, count from rate_limit_buckets where bucket in (${`policy_preview:${a.org}`}, ${`policy_preview:${b.org}`}) order by bucket`,
    );
    expect(buckets.map((x) => x.count)).toEqual([1, 1]);
  });

  it("the period is 7 or 30 days back from now, and nothing else", async () => {
    const { a, b, pa } = await pair();
    const ka = await agentKey(a);
    const fresh = await propose(ka, "custom.send_note");
    const tenDays = await propose(ka, "custom.send_note");
    const old = await propose(ka, "custom.send_note");
    const other = await propose(await agentKey(b), "custom.send_note");
    await age(tenDays, 10);
    await age(old, 31);
    await age(other, 10);
    expect((await preview(pa, DRAFT, 7)).data.map((r) => r.action_id)).toEqual([fresh]);
    expect((await preview(pa, DRAFT, 30)).data.map((r) => r.action_id)).toEqual([fresh, tenDays]);
    for (const days of [14, "7", 0, null]) {
      const r = await problemOf(await send(pa, { document: DRAFT, period_days: days }));
      expect([r.status, r.code]).toEqual([400, "validation_failed"]);
    }
  });

  it("a draft that a publish would refuse is 422 invalid_policy, and a wrong body is 400", async () => {
    const { a, pa } = await pair();
    await propose(await agentKey(a), "custom.send_note");
    const bad = [
      doc([{ id: "x", effect: "MAYBE", when: {} }]),
      { ...doc([]), secret_note: "sk_live_SECRETVALUE" },
      doc([ALLOW_CUSTOM, ALLOW_CUSTOM]),
    ];
    for (const document of bad) {
      const r = await problemOf(await send(pa, { document, period_days: 7 }));
      expect([r.status, r.code]).toEqual([422, "invalid_policy"]);
      expect(r.text).not.toContain("SECRETVALUE");
    }
    const wrong: unknown[] = [
      "{not json",
      { document: DRAFT },
      { document: DRAFT, period_days: 7, org_id: a.org },
      { document: [DRAFT], period_days: 7 },
    ];
    for (const body of wrong) {
      const r = await problemOf(await send(pa, body));
      expect([r.status, r.code]).toEqual([400, "validation_failed"]);
    }
  });

  it("a key is refused, a session needs the CSRF header, and without sessions nobody gets in", async () => {
    const { a, pa } = await pair();
    const body = { document: DRAFT, period_days: 7 };
    const byAgent = await problemOf(await call(app, "POST", PATH, await agentKey(a), body));
    expect([byAgent.status, byAgent.code]).toEqual([403, "wrong_principal_kind"]);
    const human = await key(a, ["actions:read", "policies:write"], false);
    const byHuman = await problemOf(await call(app, "POST", PATH, human, body));
    expect([byHuman.status, byHuman.code]).toEqual([403, "session_required"]);
    expect((await call(app, "POST", PATH, "lr_test_nope_nope", body)).status).toBe(401);
    expect((await app.request(PATH, { method: "POST" })).status).toBe(401);
    const noCsrf = await problemOf(
      await app.request(PATH, {
        method: "POST",
        headers: { Cookie: pa.cookie, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect([noCsrf.status, noCsrf.code]).toEqual([403, "csrf_failed"]);
    const both = await app.request(PATH, {
      method: "POST",
      headers: { Cookie: pa.cookie, "X-CSRF-Token": pa.csrf, Authorization: `Bearer ${human}` },
    });
    expect(both.status).toBe(400);
    const bare = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
    });
    expect((await send(pa, body, bare)).status).toBe(401);
    // None of the refused calls was counted against the org.
    const counted = await queryRows<{ count: number }>(
      pgx.admin,
      sql`select count from rate_limit_buckets where bucket = ${`policy_preview:${a.org}`}`,
    );
    expect(counted).toEqual([]);
  });

  it("shows 500 rows and says more exist; the totals add up to the rows shown", async () => {
    const { a, b, pa, pb } = await pair();
    // 501 actions as the product writes them: each with its operation and its hold.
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
    const out = await preview(pa, DRAFT);
    expect(out.data).toHaveLength(500);
    expect(out.more).toBe(true);
    expect(out.totals).toEqual([{ then: "REQUIRE_APPROVAL", draft: "unreadable", count: 500 }]);
    expect(out.require_approval_net).toBe(-500);
    const forB = await preview(pb, DRAFT);
    expect([forB.data.length, forB.more]).toEqual([3, false]);
  });

  it("is limited per org: the 121st call of an hour is 429 for A, and B is not affected", async () => {
    const { pa, pb } = await pair();
    // Counted before the body is read, so refused calls count too.
    await awaitSafeWindow();
    for (let i = 0; i < 120; i++) expect((await send(pa, "{")).status).toBe(400);
    const r = await send(pa, { document: DRAFT, period_days: 7 });
    expect(r.status).toBe(429);
    expect(r.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect((await preview(pb, DRAFT)).data).toEqual([]);
  });
});
