// LEV-014 (issue #351): GET /v1/actions/{id} answers `ActionStatusV1` and the receipt answers
// `ActionReceiptV1` (docs/api-spec-v1.md §3.1, §3.2, §4.9). Every answer of this file is parsed
// with the contract schema. Two tenants (A, B), two sites each, an agency org P above A; the
// states are reached the way the worker reaches them (claim, attempt, outcome, verify job).
import { randomUUID } from "node:crypto";
import { ActionReceiptV1, ActionStatusV1, HttpCheckEvidence } from "@levyrail/contracts/api";
import {
  actionEvents,
  actions,
  beginDispatch,
  budgets,
  claimJobs,
  costEntries,
  costEvents,
  costReservations,
  modelOperations,
  recordDispatchOutcome,
  insertPolicyVersion,
  recordReconcile,
  recordVerification,
  usageRecords,
  verificationResults,
  withOrg,
  withOrgSnapshot,
} from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildReceipt, statusOf, verificationItem } from "../src/receipt-json.js";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const RANDOM = "01900000-0000-7000-8000-000000000000";
const HASH = "c".repeat(64);
const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";

async function propose(o: Org, site = 0, key = "k") {
  const agent = await t.agentKey(o);
  const w = (await (
    await call(t.app, "POST", "/v1/workflows", agent, { site_id: o.sites[site] }, `w-${key}`)
  ).json()) as { workflow_id: string; post_id: string };
  const body = { workflow_id: w.workflow_id, title: "Title", content: "Body" };
  const expires = { expires_at: new Date(T0.getTime() + HOUR).toISOString() };
  const a = (await (
    await call(t.app, "POST", "/v1/actions", agent, { ...body, ...expires }, key)
  ).json()) as { action_id: string; snapshot_hash: string };
  return { id: a.action_id, hash: a.snapshot_hash, workflow: w.workflow_id, post: w.post_id };
}
type Proposed = Awaited<ReturnType<typeof propose>>;

const decide = async (o: Org, a: Proposed, decision: "approve" | "reject" = "approve") =>
  call(t.app, "POST", `/v1/approvals/${a.id}/decision`, await t.humanKey(o), {
    decision,
    snapshot_hash: a.hash,
  });

/** Claims the action's due job of `kind`, as a worker does. */
async function claim(id: string, kind: "dispatch" | "verify", seconds: number) {
  const job = (await claimJobs(t.db, at(seconds), 600, 50, [kind])).find((j) => j.actionId === id);
  if (job === undefined) throw new Error(`no ${kind} job for the action`);
  return job;
}

/** The worker's dispatch: the attempt is recorded before the call, then the outcome. */
async function dispatch(o: Org, a: Proposed, outcome: "succeeded" | "unknown") {
  const job = await claim(a.id, "dispatch", 1);
  const d = await withOrg(t.db, o.org, (tx) => beginDispatch(tx, t.cms, job, at(2)));
  if (d.outcome !== "dispatch") throw new Error(`dispatch was ${d.outcome}`);
  const post = {
    postId: a.post,
    status: "publish",
    version: "v2",
    title: "Title",
    content: "Body",
  };
  const result =
    outcome === "succeeded"
      ? ({ kind: "succeeded", post: { ...post, link: "https://a1.example/p/" } } as const)
      : ({ kind: "unknown", reason: "timeout" } as const);
  await withOrg(t.db, o.org, (tx) => recordDispatchOutcome(tx, job, d.attemptNo, result, at(3)));
}

/** Evidence as the verifier stores it for a pass; `fetched_at` carries an offset on purpose. */
const restPass = (post: string) => ({
  fetched_at: "2027-03-04T17:00:04+07:00",
  post_id: post,
  status: "publish",
  modified_gmt: "2027-03-04T10:00:03",
  content_hash: HASH,
  expected_content_hash: HASH,
  checks: { post_id: true, published: true, content: true },
  link: "https://a1.example/p/",
  error: null,
});
const publicPass = {
  fetched_at: "2027-03-04T17:00:05+07:00",
  url: "https://a1.example/p/",
  final_url: "https://a1.example/p/",
  redirects: [],
  http_status: 200,
  body_bytes: 1200,
  body_sha256: HASH,
  markers: { postid_class: true, title: true },
  error: null,
};

async function verified(o: Org, a: Proposed) {
  const job = await claim(a.id, "verify", 4);
  const checkedAt = at(5);
  await withOrg(t.db, o.org, (tx) =>
    recordVerification(
      tx,
      job,
      [
        { check: "rest_readback", result: "pass", evidence: restPass(a.post), checkedAt },
        {
          check: "public_url",
          result: "pass",
          addressClass: "public",
          evidence: publicPass,
          checkedAt,
        },
      ],
      at(5),
    ),
  );
}

/** Rows and their verification event written directly: what a faulty writer could have stored. */
async function storedVerification(
  o: Org,
  a: Proposed,
  to: string,
  rows: { check: string; result: string; evidence: unknown; addressClass?: string }[],
) {
  const job = await claim(a.id, "verify", 4);
  await t.db.transaction(async (tx) => {
    const base = { orgId: o.org, actionId: a.id, jobId: job.jobId, checkedAt: at(5) };
    const written = await tx
      .insert(verificationResults)
      .values(rows.map((r) => ({ ...base, ...r })))
      .returning();
    await tx.insert(actionEvents).values({
      orgId: o.org,
      actionId: a.id,
      axis: "verification",
      fromStatus: "NOT_CHECKED",
      toStatus: to,
      actorKind: "system",
      source: "verifier",
      data: { results: written.map((r) => r.id) },
      occurredAt: at(5),
    });
  });
}

const issues = (r: { success: boolean; error?: { issues: unknown[] } }) =>
  r.success ? [] : (r.error?.issues ?? []);

/** Both reads through the routes, each checked against its contract schema. */
async function read(key: string, id: string) {
  const s = await call(t.app, "GET", `/v1/actions/${id}`, key);
  const r = await call(t.app, "GET", `/v1/actions/${id}/receipt`, key);
  expect([s.status, r.status]).toEqual([200, 200]);
  const status = ActionStatusV1.safeParse(await s.json());
  const receipt = ActionReceiptV1.safeParse(await r.json());
  expect([issues(status), issues(receipt)]).toEqual([[], []]);
  if (!status.success || !receipt.success) throw new Error("an answer the contract refuses");
  // The two reads say the same thing about the action.
  expect(status.data).toMatchObject({
    action_id: receipt.data.action_id,
    type: receipt.data.type,
    execution_mode: receipt.data.execution_mode,
    evidence_level: receipt.data.evidence_level,
    workflow_id: receipt.data.workflow_id,
    snapshot_hash: receipt.data.snapshot.hash,
    closed_at: receipt.data.execution.closed_at,
  });
  return { status: status.data, receipt: receipt.data };
}

/** Every time of an answer ends in `Z` (spec §1.5), the evidence's included. */
function expectUtc(value: unknown) {
  const times = JSON.stringify(value).match(/"[a-z_]*_at":"[^"]*"/g) ?? [];
  expect(times.length).toBeGreaterThan(0);
  for (const time of times) expect(time).toMatch(/Z"$/);
}

const WORDPRESS_CHECKS = ["rest_readback", "public_url"];
const NO_FEE = {
  kind: "publish",
  operation_id: null,
  cost_status: "NOT_APPLICABLE",
  amount: { state: "not_applicable", note: "no_per_publish_fee" },
};

describe("a managed WordPress action, state by state", () => {
  it("PENDING, then AUTHORIZED and QUEUED, then SUCCEEDED and VERIFIED on stored evidence", async () => {
    const a = await propose(t.A);
    const human = await t.humanKey(t.A);

    const pending = await read(human, a.id);
    expect(pending.status).toMatchObject({
      type: "cms.publish_post",
      execution_mode: "managed",
      site_id: t.A.sites[0],
      post_id: a.post,
      status: { authorization: "PENDING", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
      evidence_level: null,
      closed_at: null,
    });
    expect(pending.receipt).toMatchObject({
      schema: "levyrail.receipt.v1",
      receipt_id: `rcpt_${a.id}`,
      target: { kind: "cms_post", site_id: t.A.sites[0], post_id: a.post },
      policy: {
        version: null,
        decision: "REQUIRE_APPROVAL",
        matched_rules: [],
        document_hash: null,
        reason: "no_policy",
      },
      authorization: { status: "PENDING", approval: null },
      execution: { attempts: [], report: null, token: null, closed_at: null },
      verification: { status: "NOT_CHECKED", planned_checks: WORDPRESS_CHECKS, results: [] },
      cost: { currency: "USD", lines: [NO_FEE], total: { state: "known", amount_micros: "0" } },
      events: [],
    });

    await decide(t.A, a);
    const queued = await read(await t.agentKey(t.A), a.id);
    expect(queued.status.status).toEqual({
      authorization: "AUTHORIZED",
      execution: "QUEUED",
      verification: "NOT_CHECKED",
    });
    expect(queued.receipt.authorization.approval).toMatchObject({
      decision: "approve",
      snapshot_hash: a.hash,
      approver: { user_id: t.A.user, display_name: "Approver A" },
    });
    expect(queued.receipt.execution.closed_at).toBeNull();
    expect(queued.receipt.events.map((e) => [e.seq, e.axis, e.to])).toEqual([
      [1, "authorization", "AUTHORIZED"],
      [2, "execution", "QUEUED"],
    ]);

    await dispatch(t.A, a, "succeeded");
    const observed = await read(human, a.id);
    expect(observed.status.evidence_level).toBe("observed");
    expect(observed.receipt.execution.attempts).toEqual([
      { attempt_no: 1, started_at: at(2).toISOString(), outcome: "succeeded" },
    ]);
    expect(observed.receipt.execution.closed_at).toBe(at(3).toISOString());
    // HTTP 200 from the executor is not verification (hard rule 6).
    expect(observed.receipt.verification).toMatchObject({ status: "NOT_CHECKED", results: [] });

    await verified(t.A, a);
    const done = await read(human, a.id);
    expect(done.status.status).toEqual({
      authorization: "AUTHORIZED",
      execution: "SUCCEEDED",
      verification: "VERIFIED",
    });
    expect(done.status.evidence_level).toBe("verified");
    expect(done.receipt.verification.planned_checks).toEqual(WORDPRESS_CHECKS);
    expect(done.receipt.verification.results.map((x) => [x.check, x.result])).toEqual([
      ["public_url", "pass"],
      ["rest_readback", "pass"],
    ]);
    // Evidence times are UTC: the stored +07:00 is the same instant, written with Z.
    expect(done.receipt.verification.results.map((x) => x.evidence.fetched_at)).toEqual([
      "2027-03-04T10:00:05.000Z",
      "2027-03-04T10:00:04.000Z",
    ]);
    expectUtc(done);
    // The whole chain, numbered 1..n, each axis from its first status to the one shown.
    const events = done.receipt.events;
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.map((e) => `${e.axis}:${e.from}>${e.to}`)).toEqual([
      "authorization:PENDING>AUTHORIZED",
      "execution:NOT_STARTED>QUEUED",
      "execution:QUEUED>DISPATCHING",
      "execution:DISPATCHING>SUCCEEDED",
      "verification:NOT_CHECKED>VERIFIED",
    ]);
  });

  it("an UNKNOWN outcome is open, is being reconciled and has no evidence level", async () => {
    const a = await propose(t.A, 1);
    await decide(t.A, a);
    await dispatch(t.A, a, "unknown");
    const { status, receipt } = await read(await t.humanKey(t.A), a.id);
    expect(status.status.execution).toBe("UNKNOWN");
    expect([status.evidence_level, status.closed_at]).toEqual([null, null]);
    expect(receipt.execution).toMatchObject({
      status: "UNKNOWN",
      closed_at: null,
      reconciliation_pending: true,
      manual_check_required: false,
      attempts: [{ attempt_no: 1, outcome: "unknown" }],
    });
    expect(receipt.verification).toMatchObject({ status: "NOT_CHECKED", results: [] });
  });

  it("an UNKNOWN outcome that six reads could not settle asks for a person: no open read, manual check (review of #460, S2)", async () => {
    const a = await propose(t.A, 1);
    await decide(t.A, a);
    await dispatch(t.A, a, "unknown");
    const human = await t.humanKey(t.A);
    const flags = async () => {
      const { receipt } = await read(human, a.id);
      return [receipt.execution.reconciliation_pending, receipt.execution.manual_check_required];
    };
    expect(await flags()).toEqual([true, false]);
    // The first read runs at once, then five more after 1, 5, 15, 60 and 240 minutes: each finds
    // the draft untouched (a timed-out write may still land), so nothing concludes.
    const results: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const when = 10 * 3600 + i * 5 * 3600;
      const job = (await claimJobs(t.db, at(when), 600, 50, ["reconcile"])).find(
        (j) => j.actionId === a.id,
      );
      if (job === undefined) throw new Error(`no reconcile job at read ${String(i)}`);
      results.push(
        await withOrg(t.db, t.A.org, (tx) => recordReconcile(tx, job, null, at(when + 1))),
      );
      if (i === 1) expect(await flags()).toEqual([true, false]); // the next read is scheduled
    }
    expect(results).toEqual([
      "retry_scheduled",
      "retry_scheduled",
      "retry_scheduled",
      "retry_scheduled",
      "retry_scheduled",
      "manual_check",
    ]);
    expect(await flags()).toEqual([false, true]);
    expect((await read(human, a.id)).status.status.execution).toBe("UNKNOWN");
  });

  it("FAILED rests on a failing row: a read with no error and a false check, another post's page", async () => {
    const a = await propose(t.A);
    await decide(t.A, a);
    await dispatch(t.A, a, "succeeded");
    const checks = { post_id: true, published: true, content: false };
    const other = { postid_class: "other", title: false };
    await storedVerification(t.A, a, "FAILED", [
      { check: "rest_readback", result: "fail", evidence: { ...restPass(a.post), checks } },
      { check: "public_url", result: "fail", evidence: { ...publicPass, markers: other } },
    ]);
    const { status, receipt } = await read(await t.humanKey(t.A), a.id);
    expect(status.status.verification).toBe("FAILED");
    // Levyrail saw the outcome itself, and the failed verification does not raise the level.
    expect(status.evidence_level).toBe("observed");
    expect(receipt.verification.results.map((x) => x.result)).toEqual(["fail", "fail"]);
  });

  it("a rejected and a cancelled action are closed, with their decision and nothing held", async () => {
    const rejected = await propose(t.A, 0, "r");
    await decide(t.A, rejected, "reject");
    const r = await read(await t.humanKey(t.A), rejected.id);
    expect(r.receipt.authorization).toMatchObject({
      status: "REJECTED",
      approval: { decision: "reject" },
    });
    expect(r.status.closed_at).not.toBeNull();

    const cancelled = await propose(t.A, 1, "c");
    const agent = await t.agentKey(t.A);
    // A reason a reader cannot be shown is stored (the event is append-only) and shown as null.
    await t.db.insert(actionEvents).values({
      orgId: t.A.org,
      actionId: cancelled.id,
      axis: "authorization",
      fromStatus: "PENDING",
      toStatus: "CANCELLED",
      actorKind: "agent",
      actorId: t.A.agent,
      source: "api",
      reason: "‮evil\u0007",
      occurredAt: at(1),
    });
    const c = await read(agent, cancelled.id);
    expect(c.receipt.authorization.status).toBe("CANCELLED");
    expect(c.receipt.events.at(-1)).toMatchObject({ to: "CANCELLED", reason: null });
    for (const { receipt } of [r, c])
      expect(receipt.cost.lines.map((l) => l.cost_status)).toEqual(["NOT_APPLICABLE"]);
  });
});

describe("tenant scope (hard rule 2)", () => {
  it("each tenant reads its own action; any other key gets the 404 of an unknown id, byte for byte", async () => {
    const a = await propose(t.A, 0, "a");
    const b = await propose(t.B, 1, "b");
    await decide(t.A, a);
    const own = await read(await t.humanKey(t.B), b.id);
    expect(own.status).toMatchObject({ action_id: b.id, site_id: t.B.sites[1] });
    expect(JSON.stringify(own)).not.toContain(a.id);

    const human = await t.humanKey(t.A);
    const others = [
      await t.agentKey(t.B),
      await t.humanKey(t.B),
      await t.agentKey(t.A, t.A.agent2),
      await t.humanKey(t.P),
      await t.agentKey(t.P),
    ];
    for (const path of ["", "/receipt"]) {
      const unknown = await call(t.app, "GET", `/v1/actions/${RANDOM}${path}`, human);
      const expected = [404, unknown.headers.get("Content-Type"), await unknown.text()];
      for (const key of others) {
        const res = await call(t.app, "GET", `/v1/actions/${a.id}${path}`, key);
        expect([res.status, res.headers.get("Content-Type"), await res.text()]).toEqual(expected);
      }
    }
  });
});

describe("cost: four values, never a pending 0 (hard rule 7, spec §4.9)", () => {
  /** A model operation of the workflow, taken to `status` as the cost write paths do. */
  async function operation(
    o: Org,
    workflowId: string,
    status: "PENDING" | "METERED" | "RECONCILED" | "RELEASED",
    cap = 510_000n,
    metering: "usage" | "operator" = "usage",
  ) {
    const [budget] = await t.db
      .insert(budgets)
      .values({ orgId: o.org, currency: "USD", limitMicros: 100_000_000n })
      .onConflictDoNothing()
      .returning();
    const budgetId =
      budget?.id ?? (await t.db.select().from(budgets)).find((b) => b.orgId === o.org)?.id;
    if (budgetId === undefined) throw new Error("no budget");
    // The operation and its hold are one transaction (the database refuses one without the other).
    const op = await t.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(modelOperations)
        .values({
          orgId: o.org,
          workflowId,
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: cap,
        })
        .returning();
      if (row === undefined) throw new Error("no operation");
      await tx.insert(costReservations).values({
        orgId: o.org,
        budgetId,
        operationId: row.id,
        amountMicros: cap,
        expiresAt: new Date(Date.now() + HOUR),
      });
      return row;
    });
    const row = { orgId: o.org, operationId: op.id, occurredAt: new Date() };
    const entry = { ...row, currency: "USD" };
    const event = (tx: typeof t.db, fromStatus: string, toStatus: string) =>
      tx.insert(costEvents).values({ ...row, fromStatus, toStatus });
    if (status === "RELEASED") {
      await t.db
        .insert(costEvents)
        .values({ ...row, fromStatus: "RESERVED", toStatus: "RELEASED", reason: "not_called" });
      return op.id;
    }
    await event(t.db, "RESERVED", "PENDING");
    if (status === "PENDING") return op.id;
    if (metering === "operator") {
      // ADR-004b §3: a person charges the unknown call at its cap; the entry is sourced to the decision.
      await t.db.transaction(async (tx) => {
        const id = randomUUID();
        const charged = {
          kind: "metered",
          amountNum: cap,
          amountDen: 1n,
          sourceRef: `operator:${id}`,
        };
        await tx.insert(costEntries).values({ ...entry, ...charged });
        await tx.insert(costEvents).values({
          ...row,
          id,
          fromStatus: "PENDING",
          toStatus: "METERED",
          actorKind: "user",
          actorUserId: o.user,
          reason: "operator_charged_at_cap",
          data: { note: "the provider console shows the charge" },
        });
      });
      return op.id;
    }
    await t.db.transaction(async (tx) => {
      const request = { provider: "anthropic", providerRequestId: `req_${op.id}` };
      const [usage] = await tx
        .insert(usageRecords)
        .values({ ...row, ...request, inputTokens: 1, outputTokens: 1 })
        .returning();
      const sourceRef = `usage:${usage?.id ?? ""}`;
      // 25001/3 micro-units: an exact fractional amount (ADR-004b §4).
      const metered = { kind: "metered", amountNum: 25_001n, amountDen: 3n, sourceRef };
      await tx.insert(costEntries).values({ ...entry, ...metered });
      await event(tx, "PENDING", "METERED");
    });
    if (status === "METERED") return op.id;
    await t.db.transaction(async (tx) => {
      const billed = { kind: "reconciled", amountNum: 8_400n, amountDen: 1n, sourceRef: "bill" };
      await tx.insert(costEntries).values({ ...entry, ...billed, level: "project_period" });
      await event(tx, "METERED", "RECONCILED");
    });
    return op.id;
  }

  const cap = { state: "known", amount_micros: "510000", basis: "server_cap" };
  const settled = { state: "not_applicable", note: "hold_settled" };
  const meteredValue = {
    state: "known",
    amount_micros: "8334",
    basis: "provider_usage",
    exact: { num: "25001", den: "3" },
  };

  it("a held amount is pending with its hold, and the total is pending, never 0", async () => {
    const a = await propose(t.A);
    const b = await propose(t.B, 1);
    const op = await operation(t.A, a.workflow, "PENDING");
    await operation(t.B, b.workflow, "METERED");
    await decide(t.A, a);
    const { cost } = (await read(await t.humanKey(t.A), a.id)).receipt;
    expect(cost.lines).toEqual([
      NO_FEE,
      {
        kind: "generation",
        operation_id: op,
        cost_status: "PENDING",
        amount: { state: "pending", reserved_micros: "510000" },
        estimated: cap,
        reserved: cap,
        metered: { state: "pending" },
        reconciled: { state: "pending" },
      },
    ]);
    expect(cost.lines[1]?.amount).not.toHaveProperty("amount_micros");
    expect(cost.total).toEqual({ state: "pending", known_micros: "0" });
    // Tenant B's operation is B's: its own receipt shows it, A's does not.
    expect((await read(await t.humanKey(t.B), b.id)).receipt.cost.lines).toHaveLength(2);
  });

  it("a charge a person decided is labelled operator_decision, never provider usage (review of #460, S3)", async () => {
    const a = await propose(t.A);
    await operation(t.A, a.workflow, "METERED", 510_000n, "operator");
    await decide(t.A, a);
    const { cost } = (await read(await t.humanKey(t.A), a.id)).receipt;
    const charged = { state: "known", amount_micros: "510000", basis: "operator_decision" };
    expect(cost.lines[1]).toMatchObject({
      cost_status: "METERED",
      amount: charged,
      metered: charged,
      reconciled: { state: "pending" },
    });
    expect(cost.total).toEqual({ state: "known", amount_micros: "510000" });
  });

  it("metered, reconciled and released are three different lines; amounts are exact, rounded up", async () => {
    const metered = await propose(t.A, 0, "m");
    const reconciled = await propose(t.A, 1, "r");
    const released = await propose(t.A, 0, "x");
    const ops = [
      await operation(t.A, metered.workflow, "METERED"),
      await operation(t.A, reconciled.workflow, "RECONCILED"),
      await operation(t.A, released.workflow, "RELEASED"),
    ];
    const human = await t.humanKey(t.A);
    const line = async (id: string) => (await read(human, id)).receipt.cost;

    const m = await line(metered.id);
    expect(m.lines[1]).toEqual({
      kind: "generation",
      operation_id: ops[0],
      cost_status: "METERED",
      amount: meteredValue,
      estimated: cap,
      reserved: settled,
      metered: meteredValue,
      reconciled: { state: "pending" },
    });
    expect(m.total).toEqual({
      state: "known",
      amount_micros: "8334",
      exact: { num: "25001", den: "3" },
    });

    const billed = {
      state: "known",
      amount_micros: "8400",
      basis: "provider_billing",
      level: "project_period",
    };
    const r = await line(reconciled.id);
    expect(r.lines[1]).toMatchObject({
      cost_status: "RECONCILED",
      amount: billed,
      estimated: cap,
      reserved: settled,
      metered: meteredValue,
      reconciled: billed,
    });
    expect(r.total).toEqual({ state: "known", amount_micros: "8400" });

    const x = await line(released.id);
    expect(x.lines[1]).toEqual({
      kind: "generation",
      operation_id: ops[2],
      cost_status: "RELEASED",
      amount: { state: "not_applicable", note: "hold_released" },
      estimated: cap,
      reserved: { state: "not_applicable", note: "hold_released" },
      metered: { state: "not_applicable", note: "hold_released" },
      reconciled: { state: "not_applicable", note: "hold_released" },
    });
    // No amount of an answer is a JSON number.
    expect(JSON.stringify([m, r, x]).match(/"[a-z_]*micros":\s*-?\d/g)).toBeNull();
  });
});

describe("an answer the contract refuses is never sent", () => {
  const refused = async (id: string) => {
    for (const o of [t.A, t.B]) {
      const res = await call(t.app, "GET", `/v1/actions/${id}/receipt`, await t.humanKey(o));
      if (o === t.B) expect(res.status).toBe(404);
      else {
        expect(res.status).toBe(500);
        expect(await res.text()).not.toMatch(/verification|evidence|rest_readback/);
      }
    }
  };

  it("VERIFIED on rows whose evidence does not support a pass → 500, not a receipt", async () => {
    const a = await propose(t.A);
    await decide(t.A, a);
    await dispatch(t.A, a, "succeeded");
    await storedVerification(t.A, a, "VERIFIED", [
      { check: "rest_readback", result: "pass", evidence: { note: "no readback" } },
      {
        check: "public_url",
        result: "pass",
        addressClass: "public",
        evidence: { url: "https://a1.example/p/" },
      },
    ]);
    await refused(a.id);
  });

  it("a cited row of a check the contract has no evidence type for → 500, never dropped", async () => {
    const a = await propose(t.A, 1);
    await decide(t.A, a);
    await dispatch(t.A, a, "succeeded");
    await storedVerification(t.A, a, "UNKNOWN", [
      { check: "rest_readback", result: "unknown", evidence: {} },
      { check: "dns_probe", result: "unknown", evidence: {} },
    ]);
    await refused(a.id);
  });
});

describe("a generic (delegated) action has the same two shapes", () => {
  const generic = async (o: Org, key: string) => {
    const [row] = await t.db
      .insert(actions)
      .values({
        orgId: o.org,
        type: "http.request",
        agentId: o.agent,
        idempotencyKey: key,
        fingerprint: HASH,
        targetKind: "generic",
        executionMode: "delegated",
        snapshotSchema: "levyrail.action.v1",
        snapshotHash: HASH,
        expiresAt: at(3600),
      })
      .returning();
    if (row === undefined) throw new Error("no generic action");
    return row;
  };

  it("null workflow, site and post; a generic target; nothing planned, nothing held", async () => {
    for (const o of [t.A, t.B]) {
      const row = await generic(o, `g-${o.org}`);
      const status = ActionStatusV1.parse(statusOf(row));
      expect(status).toMatchObject({
        execution_mode: "delegated",
        workflow_id: null,
        site_id: null,
        post_id: null,
        evidence_level: null,
      });
      const receipt = await withOrgSnapshot(t.db, o.org, (tx) =>
        buildReceipt(tx, o.org, row.id, "USD"),
      );
      expect(issues(ActionReceiptV1.safeParse(receipt))).toEqual([]);
      expect(receipt).toMatchObject({
        workflow_id: null,
        execution_mode: "delegated",
        target: { kind: "generic" },
        execution: { attempts: [], report: null, token: null },
        verification: { status: "NOT_CHECKED", planned_checks: [], results: [] },
        cost: {
          lines: [
            {
              kind: "action",
              operation_id: null,
              cost_status: "NOT_APPLICABLE",
              amount: { state: "not_applicable", note: "action_hold_not_recorded" },
            },
          ],
        },
      });
      // Until the delegated routes ship, the routes answer the generic 404 for it
      // (tests/critical/generic-actions.test.ts).
      const res = await call(t.app, "GET", `/v1/actions/${row.id}`, await t.humanKey(o));
      expect(res.status).toBe(404);
    }
  });
});

describe("http_check evidence is typed (docs/lev-013/spec.md §5)", () => {
  const stored = {
    fetched_at: "2027-03-04T17:00:04+07:00",
    url: "https://user:pw@shop.example/orders/1?token=leak",
    final_url: "https://shop.example/orders/1",
    redirects: [{ status: 301, location: "https://shop.example/orders/1" }],
    http_status: 200,
    body_bytes: 10,
    body_sha256: HASH,
    expected: { status: 200, body_contains: true, body_sha256: false },
    checks: { status: true, body_contains: true, body_sha256: null },
    error: "socket hang up at /srv/app.js",
    body: "never in a receipt",
  };
  const row = { id: RANDOM, check: "http_check", result: "unknown", addressClass: "public" };

  it("documented fields only, UTC, and an error the contract does not know is unrecognised", () => {
    const [item] = verificationItem({ ...row, evidence: stored }, T0.toISOString());
    expect(item).toMatchObject({ result_id: RANDOM, check: "http_check", result: "unknown" });
    expect(issues(HttpCheckEvidence.safeParse(item?.evidence))).toEqual([]);
    expect(item?.evidence).toEqual({
      fetched_at: "2027-03-04T10:00:04.000Z",
      url: "https://shop.example/orders/1",
      final_url: "https://shop.example/orders/1",
      redirects: [{ status: 301, location: "https://shop.example/orders/1" }],
      http_status: 200,
      address_class: "public",
      body_bytes: 10,
      body_sha256: HASH,
      expected: { status: 200, body_contains: true, body_sha256: false },
      checks: { status: true, body_contains: true, body_sha256: null },
      error: "unrecognised",
    });
  });

  it("a row that does not say what was expected has no typed evidence", () => {
    expect(verificationItem({ ...row, evidence: { ...stored, expected: null } }, "t")).toEqual([]);
  });
});

describe("the policy of a receipt is what the propose transaction stored (review of #460)", () => {
  const publish = (o: Org, document: Record<string, unknown>, hash: string) =>
    withOrg(t.db, o.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: o.org,
        document,
        documentHash: hash,
        createdByUserId: o.user,
      }),
    );
  const HASH_A = "a".repeat(64);
  const HASH_B = "b".repeat(64);

  it("an ALLOW and a DENY name their rules; each tenant shows its own version 1 and document hash", async () => {
    // Both orgs are at version 1, so a lookup by version alone would mix their documents.
    await publish(
      t.A,
      {
        schema: "levyrail.policy.v1",
        default: "REQUIRE_APPROVAL",
        rules: [{ id: "allow-cms", effect: "ALLOW", when: { action_type: ["cms.publish_post"] } }],
      },
      HASH_A,
    );
    await publish(
      t.B,
      {
        schema: "levyrail.policy.v1",
        default: "REQUIRE_APPROVAL",
        rules: [{ id: "deny-cms", effect: "DENY", when: { action_type: ["cms.publish_post"] } }],
      },
      HASH_B,
    );
    const allowed = await propose(t.A, 0, "pa");
    const denied = await propose(t.B, 0, "pb");
    const a = await read(await t.humanKey(t.A), allowed.id);
    const b = await read(await t.humanKey(t.B), denied.id);
    expect(a.receipt.policy).toEqual({
      version: 1,
      decision: "ALLOW",
      matched_rules: ["allow-cms"],
      document_hash: HASH_A,
    });
    expect(a.receipt.authorization.status).toBe("AUTHORIZED");
    expect(b.receipt.policy).toEqual({
      version: 1,
      decision: "DENY",
      matched_rules: ["deny-cms"],
      document_hash: HASH_B,
    });
    expect(b.receipt.authorization.status).toBe("DENIED");
  });

  it("a DENY that read no rule says its document was unreadable", async () => {
    await publish(t.A, { schema: "not-a-policy" }, HASH_A);
    const denied = await propose(t.A, 0, "pu");
    const r = await read(await t.humanKey(t.A), denied.id);
    expect(r.receipt.policy).toEqual({
      version: 1,
      decision: "DENY",
      matched_rules: [],
      document_hash: HASH_A,
      reason: "policy_unreadable",
    });
  });

  it("a REQUIRE_APPROVAL decided by rules names them, before and after the person decides (#526)", async () => {
    const document = {
      schema: "levyrail.policy.v1",
      default: "DENY",
      rules: [
        { id: "needs-human", effect: "REQUIRE_APPROVAL", when: { action_type: ["cms.*"] } },
        { id: "also-cms", effect: "ALLOW", when: { action_type: ["cms.publish_post"] } },
        { id: "never-matches", effect: "DENY", when: { action_type: ["http.request"] } },
      ],
    };
    await publish(t.A, document, HASH_A);
    // Tenant B, same ids in its own document, does not name them on A's receipt and vice versa.
    await publish(
      t.B,
      { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
      HASH_B,
    );
    const a = await propose(t.A, 0, "pr");
    const b = await propose(t.B, 0, "pr-b");
    const keyA = await t.humanKey(t.A);
    const before = await read(keyA, a.id);
    expect(before.receipt.policy).toEqual({
      version: 1,
      decision: "REQUIRE_APPROVAL",
      matched_rules: ["needs-human", "also-cms"],
      document_hash: HASH_A,
    });
    expect(before.receipt.authorization.status).toBe("PENDING");
    expect((await decide(t.A, a)).ok).toBe(true);
    const after = await read(keyA, a.id);
    expect(after.receipt.policy).toEqual(before.receipt.policy);
    expect(after.receipt.authorization.status).toBe("AUTHORIZED");
    expect((await read(await t.humanKey(t.B), b.id)).receipt.policy).toEqual({
      version: 1,
      decision: "REQUIRE_APPROVAL",
      matched_rules: [],
      document_hash: HASH_B,
    });
  });

  it("a row from before the column names its rules from its policy event; an old REQUIRE_APPROVAL names none (#526)", async () => {
    const document = (id: string, effect: string) => ({
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [{ id, effect, when: { action_type: ["cms.publish_post"] } }],
    });
    await publish(t.A, document("allow-cms", "ALLOW"), HASH_A);
    await publish(t.B, document("allow-b", "ALLOW"), HASH_B);
    const allowed = await propose(t.A, 0, "old-a");
    const allowedB = await propose(t.B, 0, "old-ab");
    await publish(t.A, document("needs-human", "REQUIRE_APPROVAL"), HASH_B);
    const pending = await propose(t.A, 0, "old-b");
    // What 0040 did to every earlier row: the column is empty. Only the owner can, with the
    // table's triggers off for the statement (guard_actions lets no direct update through).
    await t.client.exec(`alter table actions disable trigger user;
      update actions set policy_matched_rules = '{}';
      alter table actions enable trigger user;`);
    const key = await t.humanKey(t.A);
    expect((await read(key, allowed.id)).receipt.policy.matched_rules).toEqual(["allow-cms"]);
    expect((await read(await t.humanKey(t.B), allowedB.id)).receipt.policy.matched_rules).toEqual([
      "allow-b",
    ]);
    expect((await read(key, pending.id)).receipt.policy.matched_rules).toEqual([]);
  });
});
