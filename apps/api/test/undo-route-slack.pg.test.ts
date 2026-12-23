// REAL POSTGRES, `POST /v1/actions/{id}/undo` of a delegated `slack.post_message` (ADR-020 §3.1
// table, §3.6): the route's registry holds the real `slackDeleteMessageAdapter` (`undo_only`), so
// the reverse map's payload goes through the real adapter's `prepare`, not a test double. Tenants
// A and B, two sites each (undo fixtures), an agent key each; the original's read is stored
// evidence (`object_id` `<channel>:<ts>`, no `object_status`), never input.
import { randomUUID } from "node:crypto";
import { actionSnapshot } from "@levyrail/actions-core";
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

describePg("POST /v1/actions/{id}/undo of a slack.post_message (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant & { key: string }>;
  let n = 0;
  let seq = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      logger: { error: () => undefined },
    });
    for (const name of ["A", "B"] as const) {
      const t = await fx.undoTenant(`Us${name}`);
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

  /** The original's verify job, run with one passing read naming `objectId` (stored evidence). */
  const readBack = async (t: UndoTenant, a: Action, objectId: string) => {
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
    // The evidence `judgeSlackMessage` stores for a pass (connectors-verified, slack-post-message).
    const check: CheckOutcome = {
      check: "connector_read",
      result: "pass",
      evidence: {
        provider: "slack",
        verdict: "pass",
        object_id: objectId,
        posted_at: T1.toISOString(),
        failed: null,
        matched_by: "reported",
        error: null,
      },
      checkedAt: T1,
    };
    const job = { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId: a.id };
    await withOrg(pgx.worker, t.org, (tx) => recordVerification(tx, job, [check], T1));
  };

  /** A `slack.post_message` of `t` to `channel` that SUCCEEDED and whose independent read passed. */
  const posted = async (
    t: UndoTenant,
    channel: string,
    opts: { account?: string; objectId?: (ts: string) => string } = {},
  ): Promise<{ a: Action; ts: string }> => {
    const ts = `1766000000.${String(++seq).padStart(6, "0")}`;
    const { snapshot, hash } = actionSnapshot({
      action_type: "slack.post_message",
      execution_mode: "delegated",
      org_id: t.org,
      agent_id: t.agent,
      payload_schema: "levyrail.slack_post_message.v1",
      payload: {
        channel,
        text_sha256: "b".repeat(64),
        summary: "Launch note",
        ...(opts.account === undefined ? {} : { account: opts.account }),
      },
      target: null,
      estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    });
    const a = await fx.delegated(
      t,
      { type: "slack.post_message", plannedChecks: ["connector_read"], snapshotHash: hash },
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
    await readBack(t, a, opts.objectId?.(ts) ?? `${channel}:${ts}`);
    return { a: await fx.read(a.id), ts };
  };
  const undo = (key: string, id: string) =>
    call(app, "POST", `/v1/actions/${id}/undo`, key, {}, `k${String(++n)}`);
  const payloadOf = async (actionId: string) => {
    const [s] = await pgx.admin
      .select({ content: actionSnapshots.content })
      .from(actionSnapshots)
      .where(eq(actionSnapshots.actionId, actionId));
    return (s?.content as { payload?: unknown } | undefined)?.payload;
  };

  it("each org's agent undoes its own post: 201, a slack.delete_message of the read's channel and ts, through the real adapter; the other org's key gets 404", async () => {
    const account = randomUUID();
    const pa = await posted(ten.A, "C0AAAAAAAA1", { account });
    const pb = await posted(ten.B, "G0BBBBBBBB2");

    for (const [t, p, channel, acc] of [
      [ten.A, pa, "C0AAAAAAAA1", account],
      [ten.B, pb, "G0BBBBBBBB2", undefined],
    ] as const) {
      const r = await undo(t.key, p.a.id);
      expect(r.status).toBe(201);
      const body = UndoActionResponse.parse(await r.json());
      expect([body.type, body.undoes, body.policy.decision]).toEqual([
        "slack.delete_message",
        p.a.id,
        "REQUIRE_APPROVAL",
      ]);
      const [u] = await pgx.admin.select().from(actions).where(eq(actions.id, body.action_id));
      expect([u?.orgId, u?.executionMode, u?.undoesActionId]).toEqual([t.org, "delegated", p.a.id]);
      expect(await payloadOf(body.action_id)).toEqual({
        channel,
        ts: p.ts,
        ...(acc === undefined ? {} : { account: acc }),
      });
    }

    // Tenant scope comes from the key: B's key on A's post finds nothing; nothing is written.
    const { a: other } = await posted(ten.A, "C0AAAAAAAA1");
    const x = await undo(ten.B.key, other.id);
    expect(x.status).toBe(404);
    expect(Problem.safeParse(await x.json()).success).toBe(true);
    expect(
      (await pgx.admin.select().from(actions).where(eq(actions.undoesActionId, other.id))).length,
    ).toBe(0);
  });

  it("a read naming another channel than the original's snapshot is not_undoable no_known_target; nothing is written", async () => {
    const { a } = await posted(ten.A, "C0AAAAAAAA1", { objectId: (ts) => `C0ZZZZZZZZ9:${ts}` });
    const r = await undo(ten.A.key, a.id);
    expect(r.status).toBe(409);
    const p = (await r.json()) as { code?: string; reason?: string; detail?: string };
    expect(p.code).toBe("not_undoable");
    expect(JSON.stringify(p)).toContain("no_known_target");
    expect(
      (await pgx.admin.select().from(actions).where(eq(actions.undoesActionId, a.id))).length,
    ).toBe(0);
  });
});
