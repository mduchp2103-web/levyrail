// REAL POSTGRES: migration 0065 (LEV-010 slice L2a; ADR-010 §2.8 points 2 and 3;
// docs/lev-010/spec-erasure.md §3): after an org's content is erased, a write to an append-only
// content table is stored with the tombstone or refused (`content_erased`), never with
// plaintext, and a write that races the erasure is either seen by it or waits for it.
// Tenants A and B, one site each. `erase_account()` is a later slice: here the erasure is the
// owner taking `erasure_lock()` and inserting the marker.
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionAgents,
  actionSnapshots,
  cmsDrafts,
  cmsSites,
  costAlerts,
  policies,
  reportExecutionResult,
  setKillSwitch,
  users,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pending = async (p: Promise<unknown>, ms = 400): Promise<boolean> =>
  Promise.race([
    p.then(
      () => false,
      () => false,
    ),
    sleep(ms).then(() => true),
  ]);
const soon = async <T>(p: Promise<T>, ms = 5000): Promise<T> =>
  Promise.race([
    p,
    sleep(ms).then(() => {
      throw new Error(`still waiting after ${String(ms)} ms`);
    }),
  ]);
const TOMB = { erased: true };

describePg("erasure write guard, append-only content (0065, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let A: DelegatedTenant;
  let B: DelegatedTenant;
  const started = {} as Record<"a1" | "a2" | "a3" | "a4" | "b1" | "b2", StartedAction>;
  let eraser: pg.PoolClient | undefined;
  let person: string;

  /** Everything the org's rows of the event, report and alert ledgers hold for an action. */
  const ledger = (s: StartedAction) =>
    queryRows<{ t: string; reason: string | null; data: unknown }>(
      pgx.admin,
      sql`select 'event' as t, e.reason, e.data from action_events e
            where e.action_id = ${s.action}::uuid and e.source = 'report'
          union all
          select 'report', null, r.usage_result from execution_reports r
            where r.action_id = ${s.action}::uuid
          order by 1`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    A = await delegatedTenant(pgx, "A", 100_000_000n);
    B = await delegatedTenant(pgx, "B", 100_000_000n);
    for (const k of ["a1", "a2", "a3", "a4"] as const) {
      started[k] = await startDelegated(app, A, A.keys[0]);
    }
    for (const k of ["b1", "b2"] as const) started[k] = await startDelegated(app, B, B.keys[0]);
    const p = await pgx.adminPool.query<{ id: string }>(
      "insert into people (id, email) values (gen_random_uuid(), 'gone@example.test') returning id",
    );
    person = p.rows[0]?.id ?? "";
  });
  afterAll(async () => {
    if (eraser !== undefined) {
      await eraser.query("rollback").catch(() => undefined);
      eraser.release();
    }
    await pgx.close();
  });

  it("every content table carries the guard, last among its insert triggers", async () => {
    const rows = await queryRows<{ t: string; mode: string; cols: string; last: boolean }>(
      pgx.admin,
      sql`select g.tgrelid::regclass::text as t,
                 split_part(encode(g.tgargs, 'escape'), '\\000', 1) as mode,
                 array_to_string((string_to_array(rtrim(encode(g.tgargs, 'escape'), '\\000'), '\\000'))[2:], ',') as cols,
                 not exists (select 1 from pg_trigger o where o.tgrelid = g.tgrelid
                   and not o.tgisinternal and o.tgtype & 2 > 0 and o.tgtype & 4 > 0
                   and o.tgname > g.tgname) as last
          from pg_trigger g where g.tgname = 'zz_erasure_guard' order by 1`,
    );
    expect(rows.every((r) => r.last)).toBe(true);
    expect(rows.map((r) => `${r.t} ${r.mode} ${r.cols}`.trim())).toEqual([
      "action_agents refuse",
      "action_events tombstone reason,data",
      "action_observations tombstone evidence",
      "action_snapshots refuse",
      "budget_events tombstone note",
      "chat_link_codes refuse",
      "client_confirmation_emails refuse",
      "cms_drafts refuse",
      "cms_sites refuse",
      "confirmation_anchor_leaves refuse",
      "confirmation_requests refuse",
      "confirmation_signatures refuse",
      "connector_accounts refuse",
      "connector_evidence_keys refuse",
      "cost_alerts tombstone data",
      "cost_events tombstone reason,data",
      "email_checks refuse",
      "evidence_packs refuse",
      "execution_reports tombstone usage_result,idempotency_key=id,external_action_id=id",
      "execution_tokens refuse",
      "idempotency_keys tombstone response_body",
      "notification_settings refuse",
      "oauth_flows refuse",
      "outbox_deliveries tombstone error",
      // Its own function (0066): the event keeps its id and type.
      "outbox_events",
      "policies refuse",
      "receipt_anchor_leaves refuse",
      "receipt_confirmations refuse",
      "receipt_signatures refuse",
      "report_branding refuse",
      "report_export_events refuse",
      "slack_installations refuse",
      "usage_records tombstone provider=id,provider_request_id=id",
      "users refuse",
      "vat_info_blocks tombstone block",
      "verification_anchor_leaves refuse",
      "verification_checks tombstone evidence",
      "verification_results tombstone evidence",
      "verifications tombstone external,payload,idempotency_key=id,object_id=id",
      "verification_signatures refuse",
      "wallet_limit_events tombstone before,after",
      "webhook_endpoints refuse",
      "workflows refuse",
      "x402_reports tombstone transaction=id",
    ]);
    // The kill switch has its own guard: it must not take the erasure lock (lock order).
    const ks = await queryRows<{ f: string }>(
      pgx.admin,
      sql`select tgfoid::regproc::text as f from pg_trigger
          where tgrelid = 'kill_switches'::regclass and tgname = 'zz_erasure_guard_reason'`,
    );
    expect(ks.map((r) => r.f)).toEqual(["erasure_guard_switch_reason"]);
    const grants = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) as n from pg_proc p
          where p.proname in ('erasure_guard', 'erasure_guard_switch_reason')
            and (has_function_privilege('levyrail_app', p.oid, 'execute')
              or has_function_privilege('public', p.oid, 'execute'))`,
    );
    expect(grants[0]?.n).toBe("0");
  });

  it("before the erasure a report is stored as it was sent", async () => {
    await reportDelegated(app, started.a1, "succeeded");
    await reportDelegated(app, started.b1, "succeeded");
    for (const s of [started.a1, started.b1]) {
      const rows = await ledger(s);
      expect(rows.map((r) => r.t)).toEqual(["event", "report"]);
      expect(rows[0]?.data).toMatchObject({ outcome: "succeeded" });
      expect(rows[1]?.data).toEqual([]);
    }
  });

  it("a report under way is seen by the erasure; one that comes during it waits and is stored with the tombstone", async () => {
    // Writer under way: its report is made, its transaction still open.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reported!: () => void;
    const ready = new Promise<void>((r) => (reported = r));
    const s = started.a2;
    const writer = withOrg(app, A.org, async (tx) => {
      await reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: s.key,
        outcome: "succeeded",
        externalActionId: null,
        cost: { state: "unknown" },
        idempotencyKey: `report:${s.action}`,
        fingerprint: hex(`body:${s.action}`),
      });
      reported();
      await gate;
    });
    writer.catch(() => undefined);
    await ready;

    eraser = await pgx.adminPool.connect();
    await eraser.query("begin");
    const locking = eraser.query("select erasure_lock($1::uuid)", [A.org]);
    expect(await pending(locking)).toBe(true);
    release();
    await soon(writer);
    await soon(locking);
    // The erasure's next statement sees the writer's rows (its UPDATEs would replace them).
    const seen = await eraser.query<{ n: string }>(
      "select count(*) as n from execution_reports where action_id = $1::uuid",
      [s.action],
    );
    expect(seen.rows[0]?.n).toBe("1");

    // A report that comes while the erasure holds the lock: waits, whatever its token says.
    const late = reportDelegated(app, started.a3, "succeeded");
    expect(await pending(late)).toBe(true);
    // Tenant B is not held up.
    await soon(reportDelegated(app, started.b2, "succeeded"));

    const req = await eraser.query<{ id: string }>(
      `insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
       values (gen_random_uuid(), $1::uuid, array[$2]::uuid[], $3, 'op', 'asked', '{}'::jsonb)
       returning id`,
      [person, A.org, "cd".repeat(32)],
    );
    await eraser.query(
      `insert into org_content_erasures (org_id, erased_at, erasure_request_id)
       values ($1::uuid, now(), $2::uuid)`,
      [A.org, req.rows[0]?.id],
    );
    expect(await pending(late, 200)).toBe(true);
    await eraser.query("commit");
    eraser.release();
    eraser = undefined;

    const r = await soon(late);
    expect(r.executionStatus).toBe("SUCCEEDED");
    const rows = await ledger(started.a3);
    expect(rows).toEqual([
      { t: "event", reason: null, data: TOMB },
      { t: "report", reason: null, data: TOMB },
    ]);
    // B's report of the same moment is whole.
    const b = await ledger(started.b2);
    expect(b[0]?.data).toMatchObject({ outcome: "succeeded" });
    expect(b[1]?.data).toEqual([]);
  });

  it("after the erasure: a report, its replay and an alert hold the tombstone only", async () => {
    const first = await reportDelegated(app, started.a4, "failed");
    expect(first.executionStatus).toBe("FAILED");
    // The stored key is a tombstone (ADR-010 §2.11): a replay is refused, sends and stores nothing.
    const stored = () =>
      queryRows(
        pgx.admin,
        sql`select * from execution_reports where action_id = ${started.a4.action}::uuid`,
      );
    const once = await stored();
    await expectDbError(reportDelegated(app, started.a4, "failed"), /result_already_reported/);
    expect(once).toHaveLength(1);
    expect(await stored()).toEqual(once);
    expect(await ledger(started.a4)).toEqual([
      { t: "event", reason: null, data: TOMB },
      { t: "report", reason: null, data: TOMB },
    ]);

    await withOrg(pgx.admin, A.org, (tx) =>
      tx.insert(costAlerts).values({
        orgId: A.org,
        operationId: started.a4.op,
        kind: "usage_mismatch",
        data: { secret: "plaintext of A" },
      }),
    );
    await withOrg(pgx.admin, B.org, (tx) =>
      tx.insert(costAlerts).values({
        orgId: B.org,
        operationId: started.b2.op,
        kind: "usage_mismatch",
        data: { secret: "plaintext of B" },
      }),
    );
    const alerts = await queryRows<{ org_id: string; data: unknown }>(
      pgx.admin,
      sql`select org_id, data from cost_alerts where kind = 'usage_mismatch'
          order by (org_id = ${A.org}::uuid) desc`,
    );
    expect(alerts).toEqual([
      { org_id: A.org, data: TOMB },
      { org_id: B.org, data: { secret: "plaintext of B" } },
    ]);

    // Nothing written for A since the erasure holds the words of a report.
    const dump = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) as n from (
            select data::text as x from action_events
              where org_id = ${A.org}::uuid and action_id in (${started.a3.action}::uuid, ${started.a4.action}::uuid)
                and source = 'report'
            union all select usage_result::text from execution_reports
              where org_id = ${A.org}::uuid and action_id in (${started.a3.action}::uuid, ${started.a4.action}::uuid)
            union all select data::text from cost_alerts where org_id = ${A.org}::uuid
          ) d where d.x <> '{"erased": true}'`,
    );
    expect(dump[0]?.n).toBe("0");
  });

  it("after the erasure: a new snapshot, draft, site, agent, user or policy is refused; tenant B's are stored", async () => {
    const attempts = (t: DelegatedTenant, tag: string, actionId: string) => ({
      agent: () =>
        withOrg(app, t.org, (tx) =>
          tx.insert(actionAgents).values({ orgId: t.org, name: `n-${tag}` }),
        ),
      user: () =>
        withOrg(app, t.org, (tx) => tx.insert(users).values({ orgId: t.org, displayName: tag })),
      site: () =>
        withOrg(app, t.org, (tx) =>
          tx.insert(cmsSites).values({
            orgId: t.org,
            kind: "wordpress",
            baseUrl: `https://${tag}.example`,
            credentialRef: "WP_DEMO",
          }),
        ),
      draft: () =>
        withOrg(app, t.org, (tx) =>
          tx
            .insert(cmsDrafts)
            .values({ orgId: t.org, siteId: t.site, postId: tag === "ea" ? "901" : "902" }),
        ),
      policy: () =>
        withOrg(pgx.admin, t.org, (tx) =>
          tx.insert(policies).values({
            orgId: t.org,
            document: { schema: "levyrail.policy.v9", tag },
            documentHash: hex(`policy:${tag}`),
            createdByUserId: t.user,
          }),
        ),
      snapshot: () =>
        withOrg(pgx.admin, t.org, (tx) =>
          tx.insert(actionSnapshots).values({
            orgId: t.org,
            actionId,
            schemaVersion: "levyrail.action.v1",
            content: { tag },
            hash: hex(`snap-row:${tag}`),
          }),
        ),
    });
    for (const [name, run] of Object.entries(attempts(A, "ea", started.a4.action))) {
      await expectDbError(run(), /content_erased/).catch((e: unknown) => {
        throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    for (const [name, run] of Object.entries(attempts(B, "eb", started.b2.action))) {
      await run().catch((e: unknown) => {
        throw new Error(`${name} of B: ${e instanceof Error ? e.message : String(e)}`, {
          cause: e,
        });
      });
    }
  });

  it("the kill switch after the erasure: a user's reason becomes the tombstone, an operator's stays, and no erasure lock is taken", async () => {
    // An erasure of A "running" (its lock held) does not hold up a switch of A: the setter
    // never comes to the erasure gate.
    const holder = await pgx.adminPool.connect();
    try {
      await holder.query("begin");
      await holder.query("select erasure_lock($1::uuid)", [A.org]);
      await soon(
        setKillSwitch(app, A.org, {
          userId: A.user,
          scope: "org",
          apiKeyId: null,
          state: "on",
          reason: "words of the customer",
        }),
      );
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    await setKillSwitch(app, B.org, {
      userId: B.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "words of B",
    });
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator Đ', 'erasure request 7')", [
      A.org,
    ]);
    const rows = await queryRows<{ org_id: string; actor_kind: string; reason: string }>(
      pgx.admin,
      sql`select org_id, actor_kind, reason from kill_switches
          where org_id in (${A.org}::uuid, ${B.org}::uuid) order by seq`,
    );
    expect(rows).toEqual([
      { org_id: A.org, actor_kind: "user", reason: "erased" },
      { org_id: B.org, actor_kind: "user", reason: "words of B" },
      { org_id: A.org, actor_kind: "operator", reason: "erasure request 7" },
    ]);
  });
});
