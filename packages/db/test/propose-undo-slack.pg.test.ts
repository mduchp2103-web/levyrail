// REAL POSTGRES: proposing the undo of a delegated `slack.post_message` (ADR-020 §3.1 table, A3).
// Tenants A and B, each with two sites, an agent with two keys and two users. The original
// SUCCEEDED and its independent read passed with `object_id` `<channel>:<ts>` (§3.6) and no
// `object_status`; the undo is a `slack.delete_message` whose `channel` and `ts` come from that
// evidence, never from input. The reverse adapter is a test double marked `undo_only` (packages/db
// does not load the connectors), with the real adapter's payload rules that matter here.
import { randomUUID } from "node:crypto";
import {
  type Adapter,
  ACTION_SNAPSHOT_SCHEMA,
  AdapterPayloadError,
  actionSnapshot,
  createRegistry,
  httpRequestAdapter,
} from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type ProposeUndoInput,
  type UndoPrincipal,
  actionSnapshots,
  jobs,
  proposeUndo,
  recordVerification,
  withOrg,
} from "../src/index.js";
import { T0 } from "./action-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { type Action, HOUR, type UndoTenant, undoFixtures } from "./undo-fixtures.js";

const T1 = new Date(T0.getTime() + 1000);
const NOW = new Date(Date.now());
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHANNEL = /^[CGD][A-Z0-9]{8,20}$/;
const TS = /^[1-9][0-9]{9}\.[0-9]{6}$/;
const HASH = "a".repeat(64);

/** `slack.delete_message` as the undo path sees it: `{channel, ts, account?}`, zero cost. */
const deleteMessage: Adapter = {
  types: ["slack.delete_message"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: false, verify: true, report_cost: false },
  undo_only: true,
  prepare(payload) {
    const { channel, ts, account } = payload;
    if (typeof channel !== "string" || !CHANNEL.test(channel))
      throw new AdapterPayloadError("invalid_channel", "$.channel");
    if (typeof ts !== "string" || !TS.test(ts)) throw new AdapterPayloadError("invalid_ts", "$.ts");
    if (account !== undefined && (typeof account !== "string" || !UUID.test(account)))
      throw new AdapterPayloadError("invalid_account", "$.account");
    return {
      payload_schema: "levyrail.slack_delete_message.v1",
      payload: { channel, ts, ...(account === undefined ? {} : { account }) },
      target: { host: "slack.com", url: "https://slack.com/api/chat.delete" },
    };
  },
  estimate: (_p, declared) => {
    if (declared?.state !== "known" || declared.amount_micros !== "0")
      throw new Error("a zero estimate is declared");
    return declared;
  },
  verification_plan: (s) =>
    s.schema === ACTION_SNAPSHOT_SCHEMA
      ? [
          {
            check: "connector_read",
            params: {
              provider: "slack",
              channel: s.payload["channel"] ?? null,
              ts: s.payload["ts"] ?? null,
            },
          },
        ]
      : [],
};
const REGISTRY = createRegistry([httpRequestAdapter, deleteMessage]);

describePg("proposing the undo of a slack.post_message (real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("SlA");
    ten.B = await fx.undoTenant("SlB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  let seq = 0;
  /** A fresh message `ts` (unique per test run; the evidence key is the org's `object_id`). */
  const nextTs = () => `1765000000.${String(++seq).padStart(6, "0")}`;

  const verify = async (t: UndoTenant, a: Action, checks: readonly CheckOutcome[]) => {
    const [j] = await withOrg(pgx.worker, t.org, (tx) =>
      tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId: a.id, runAfter: T0 })
        .returning(),
    );
    const claimed = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = claimed.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    const job = { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId: a.id };
    return withOrg(pgx.worker, t.org, (tx) => recordVerification(tx, job, checks, T1));
  };
  /** The evidence `judgeSlackMessage` stores for a pass (connectors-verified, slack-post-message). */
  const read = (objectId: string, over: Record<string, unknown> = {}): CheckOutcome => ({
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
      ...over,
    },
    checkedAt: T1,
  });

  /** A `slack.post_message` of `t` to `channel` that SUCCEEDED, with its snapshot and a read. */
  const posted = async (
    t: UndoTenant,
    opts: {
      channel?: string;
      account?: string;
      checks?: (channel: string, ts: string) => readonly CheckOutcome[];
    } = {},
  ): Promise<{ a: Action; channel: string; ts: string }> => {
    const channel = opts.channel ?? "C0123456789";
    const ts = nextTs();
    const type = "slack.post_message";
    const { snapshot, hash } = actionSnapshot({
      action_type: type,
      execution_mode: "delegated",
      org_id: t.org,
      agent_id: t.agent,
      payload_schema: "levyrail.slack_post_message.v1",
      payload: {
        channel,
        text_sha256: HASH,
        summary: "Launch note",
        ...(opts.account === undefined ? {} : { account: opts.account }),
      },
      target: null,
      estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    });
    const a = await fx.delegated(
      t,
      { type, plannedChecks: ["connector_read"], snapshotHash: hash },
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
    const checks = opts.checks?.(channel, ts) ?? [read(`${channel}:${ts}`)];
    await verify(t, a, checks);
    return { a: await fx.read(a.id), channel, ts };
  };
  const agent = (t: UndoTenant): UndoPrincipal => ({
    kind: "agent",
    orgId: t.org,
    agentId: t.agent,
  });
  const input = (a: Action, k: string): ProposeUndoInput => ({
    actionId: a.id,
    idempotencyKey: k,
    summary: "wrong channel",
    expiresAt: new Date(NOW.getTime() + HOUR),
    registry: REGISTRY,
  });
  const undo = (t: UndoTenant, i: ProposeUndoInput) =>
    withOrg(pgx.app, t.org, (tx) => proposeUndo(tx, agent(t), i, NOW));
  const refused = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      const x = e as { code?: string; reason?: string };
      return [x.code ?? "error", x.reason ?? null];
    }
    return ["proposed", null];
  };
  const snapshotOf = async (actionId: string) =>
    (
      await queryRows<{ content: unknown }>(
        pgx.admin,
        sql`select content from action_snapshots where action_id = ${actionId}::uuid`,
      )
    )[0]?.content;

  it("each org's agent undoes its own post: the delete names the channel and ts of the read, the account of the snapshot", async () => {
    const account = randomUUID();
    const pa = await posted(ten.A, { account });
    const pb = await posted(ten.B, { channel: "G0ABCDEFGH1" });
    const ra = await undo(ten.A, input(pa.a, "s1"));
    const rb = await undo(ten.B, input(pb.a, "s1"));
    for (const [r, p, acc] of [
      [ra, pa, account],
      [rb, pb, undefined],
    ] as const) {
      expect([r.created, r.decision]).toEqual([true, "REQUIRE_APPROVAL"]);
      const u = await fx.read(r.actionId);
      expect([u.type, u.executionMode, u.undoesActionId, u.orgId]).toEqual([
        "slack.delete_message",
        "delegated",
        p.a.id,
        p.a.orgId,
      ]);
      expect(await snapshotOf(u.id)).toMatchObject({
        action_type: "slack.delete_message",
        payload: { channel: p.channel, ts: p.ts, ...(acc === undefined ? {} : { account: acc }) },
        undo: {
          undoes_action_id: p.a.id,
          target_state: { object_id: `${p.channel}:${p.ts}`, object_status: null },
        },
      });
    }
    // No `account` is invented for B's post, which named none.
    expect(((await snapshotOf(rb.actionId)) as { payload: object }).payload).toEqual({
      channel: pb.channel,
      ts: pb.ts,
    });
    // Another org's post is not found, from the credential's org.
    expect(await refused(undo(ten.A, input(pb.a, "s2")))).toEqual(["not_found", null]);
  });

  it("no_known_target: a read naming another channel, a malformed id or ts, a status, a stored account the reverse refuses", async () => {
    const cases = [
      await posted(ten.A, { checks: (_c, ts) => [read(`C0OTHER0001:${ts}`)] }),
      await posted(ten.A, { checks: (c) => [read(`${c}:not-a-ts`)] }),
      await posted(ten.A, { checks: (c, ts) => [read(`${c}:${ts}:x`)] }),
      await posted(ten.A, { checks: (_c, ts) => [read(`c0lower00001:${ts}`)] }),
      await posted(ten.A, { checks: (c, ts) => [read(`${c}${ts}`)] }),
      await posted(ten.A, {
        checks: (c, ts) => [read(`${c}:${ts}`, { object_status: "deleted" })],
      }),
      await posted(ten.A, { account: "not-a-uuid" }),
      await posted(ten.B, { checks: (c, ts) => [read(`${c}:${ts}`), read(`${c}:${ts}`)] }),
    ];
    for (const [i, { a }] of cases.entries()) {
      const t = a.orgId === ten.B.org ? ten.B : ten.A;
      expect(await refused(undo(t, input(a, `n${String(i)}`))), String(i)).toEqual([
        "not_undoable",
        "no_known_target",
      ]);
    }
  });
});
