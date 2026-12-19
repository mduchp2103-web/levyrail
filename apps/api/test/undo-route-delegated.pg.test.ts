// REAL POSTGRES, `POST /v1/actions/{id}/undo` of a DELEGATED original (ADR-020 §3.1, §3.5): the
// route gives `proposeUndo` the API's adapter registry, so the reverse of a delegated type
// (`notion.create_page` → `notion.archive_page`, `undo_only`) is found, as on `POST /v1/actions`.
// Without it every delegated undo answered `type_has_no_undo` (levyrail-ops #4 7860857944).
// Tenants A and B, two sites each (undo fixtures), an agent with two keys each; the original's
// read is stored evidence, never input.
import { randomUUID } from "node:crypto";
import { ACTION_SNAPSHOT_SCHEMA, actionSnapshot } from "@levyrail/actions-core";
import { Problem } from "@levyrail/contracts";
import { UndoActionResponse } from "@levyrail/contracts/api";
import {
  type CheckOutcome,
  actionSnapshots,
  actions,
  createApiKey,
  jobs,
  recordVerification,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { T0 } from "../../../packages/db/test/action-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  type Action,
  HOUR,
  type UndoTenant,
  undoFixtures,
} from "../../../packages/db/test/undo-fixtures.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const T1 = new Date(T0.getTime() + 1000);
const CREATED = "2027-03-04T09:00:00.000Z";

describePg("POST /v1/actions/{id}/undo of a delegated original (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant & { key: string }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
    });
    for (const name of ["A", "B"] as const) {
      const t = await fx.undoTenant(`Ud${name}`);
      const k = await createApiKey(pgx.admin, t.org, ["actions:write"], {
        pepper: PEPPER,
        agentId: t.agent,
      });
      ten[name] = { ...t, key: k.key };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The original's verify job, run with one passing read of `page` (stored evidence). */
  const readBack = async (t: UndoTenant, a: Action, page: string) => {
    const [j] = await withOrg(pgx.worker, t.org, (tx) =>
      tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId: a.id, runAfter: T0 })
        .returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    const check: CheckOutcome = {
      check: "connector_read",
      result: "pass",
      evidence: {
        provider: "notion",
        verdict: "pass",
        object_id: `${page}@${CREATED}`,
        object_status: "active",
        created_at: CREATED,
        properties_checked: "0",
        failed: null,
        error: null,
      },
      checkedAt: T1,
    };
    const job = { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId: a.id };
    await withOrg(pgx.worker, t.org, (tx) => recordVerification(tx, job, [check], T1));
  };

  /** A `notion.create_page` of `t` that SUCCEEDED and whose independent read passed. */
  const created = async (t: UndoTenant): Promise<{ a: Action; page: string }> => {
    const page = randomUUID();
    const { snapshot, hash } = actionSnapshot({
      action_type: "notion.create_page",
      execution_mode: "delegated",
      org_id: t.org,
      agent_id: t.agent,
      payload_schema: "levyrail.notion_create_page.v1",
      payload: {
        parent: { kind: "page", id: randomUUID() },
        title: "Launch notes",
        properties: {},
      },
      target: null,
      estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    });
    expect(snapshot.schema).toBe(ACTION_SNAPSHOT_SCHEMA);
    const a = await fx.delegated(
      t,
      { type: "notion.create_page", plannedChecks: ["connector_read"], snapshotHash: hash },
      "succeeded",
    );
    await withOrg(pgx.app, t.org, (tx) =>
      tx.insert(actionSnapshots).values({
        orgId: t.org,
        actionId: a.id,
        schemaVersion: snapshot.schema,
        content: snapshot,
        hash,
      }),
    );
    await readBack(t, a, page);
    return { a: await fx.read(a.id), page };
  };
  const undo = (key: string, id: string) =>
    call(app, "POST", `/v1/actions/${id}/undo`, key, {}, `k${String(++n)}`);

  it("an agent undoes its created Notion page: 201, a notion.archive_page built from the stored read; the other org's key cannot see it", async () => {
    const { a, page } = await created(ten.A);
    const { a: b } = await created(ten.B);

    const r = await undo(ten.A.key, a.id);
    expect(r.status).toBe(201);
    const body = UndoActionResponse.parse(await r.json());
    expect([body.type, body.undoes, body.policy.decision]).toEqual([
      "notion.archive_page",
      a.id,
      "REQUIRE_APPROVAL",
    ]);
    const [u] = await pgx.admin.select().from(actions).where(eq(actions.id, body.action_id));
    expect({ type: u?.type, undoes: u?.undoesActionId, org: u?.orgId }).toEqual({
      type: "notion.archive_page",
      undoes: a.id,
      org: ten.A.org,
    });
    const [s] = await pgx.admin
      .select({ content: actionSnapshots.content })
      .from(actionSnapshots)
      .where(eq(actionSnapshots.actionId, body.action_id));
    expect((s?.content as { payload?: unknown } | undefined)?.payload).toEqual({ page_id: page });

    // Tenant scope comes from the key: A's key on B's original finds nothing, and B's is untouched.
    const x = await undo(ten.A.key, b.id);
    expect(x.status).toBe(404);
    expect(Problem.safeParse(await x.json()).success).toBe(true);
    expect(
      (await pgx.admin.select().from(actions).where(eq(actions.undoesActionId, b.id))).length,
    ).toBe(0);
  });

  it("a blocked budget refuses a delegated undo with 409 budget_blocked, nothing written; the other org is unaffected", async () => {
    const { a } = await created(ten.A);
    const { a: b } = await created(ten.B);
    await pgx.admin.execute(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${ten.A.budget}`,
    );
    try {
      const r = await undo(ten.A.key, a.id);
      expect(r.status).toBe(409);
      const p = Problem.parse(await r.json());
      expect([p.code, p.retryable]).toEqual(["budget_blocked", false]);
      expect(
        (await pgx.admin.select().from(actions).where(eq(actions.undoesActionId, a.id))).length,
      ).toBe(0);
      // B's budget is its own: B's undo is proposed.
      expect((await undo(ten.B.key, b.id)).status).toBe(201);
    } finally {
      await pgx.admin.execute(
        sql`update budgets set blocked_at = null, blocked_reason = null where id = ${ten.A.budget}`,
      );
    }
  });
});
