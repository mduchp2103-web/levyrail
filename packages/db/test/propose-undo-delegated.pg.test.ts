// REAL POSTGRES: proposing the undo of a delegated original (ADR-020 §3.1, §3.3, §3.4; amendment
// A3; levyrail-ops #4 7848787190). Tenants A and B, each with two sites, an agent with two keys and
// two users. The original is a `notion.create_page` that SUCCEEDED and whose independent read
// passed; the undo is a `notion.archive_page` built from its snapshot and stored evidence, never
// from input. The reverse adapter is a test double marked `undo_only` (packages/db does not load
// the connectors), with the real adapter's payload rules that matter here.
import { randomUUID } from "node:crypto";
import {
  type Adapter,
  ACTION_SNAPSHOT_SCHEMA,
  AdapterPayloadError,
  actionSnapshot,
  createRegistry,
  httpRequestAdapter,
} from "@levyrail/actions-core";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  KillSwitchActive,
  type ProposeUndoInput,
  type UndoPrincipal,
  actionSnapshots,
  costReservations,
  insertPolicyVersion,
  jobs,
  modelOperations,
  proposeUndo,
  recordVerification,
  setKillSwitch,
  withOrg,
} from "../src/index.js";
import { T0, hex } from "./action-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { type Action, HOUR, type UndoTenant, undoFixtures } from "./undo-fixtures.js";

const T1 = new Date(T0.getTime() + 1000);
const NOW = new Date(Date.now());
const CREATED = "2027-03-04T09:00:00.000Z";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `notion.archive_page` as the undo path sees it: a payload `{page_id, account?}`, zero cost. */
const archive = (undoOnly: boolean): Adapter => ({
  types: ["notion.archive_page"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: false, verify: true, report_cost: false },
  ...(undoOnly ? { undo_only: true as const } : {}),
  prepare(payload) {
    const id = payload["page_id"];
    if (typeof id !== "string" || !UUID.test(id))
      throw new AdapterPayloadError("invalid_page_id", "$.page_id");
    const account = payload["account"];
    if (account !== undefined && (typeof account !== "string" || !UUID.test(account)))
      throw new AdapterPayloadError("invalid_account", "$.account");
    return {
      payload_schema: "levyrail.notion_archive_page.v1",
      payload: { page_id: id, ...(account === undefined ? {} : { account }) },
      target: { host: "api.notion.com", url: `https://api.notion.com/v1/pages/${id}` },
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
              provider: "notion",
              page: { id: s.payload["page_id"] ?? null },
              properties: {},
            },
          },
        ]
      : [],
});
const REGISTRY = createRegistry([httpRequestAdapter, archive(true)]);

describePg("proposing the undo of a delegated original (real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("PdA");
    ten.B = await fx.undoTenant("PdB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The run of the original's verify job with these checks. */
  const verify = async (t: UndoTenant, a: Action, checks: readonly CheckOutcome[]) => {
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
    const job = { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId: a.id };
    return withOrg(pgx.worker, t.org, (tx) => recordVerification(tx, job, checks, T1));
  };
  const read = (
    page: string,
    over: Record<string, unknown> = {},
    result: CheckOutcome["result"] = "pass",
  ): CheckOutcome => ({
    check: "connector_read",
    result,
    evidence: {
      provider: "notion",
      verdict: result === "pass" ? "pass" : "mismatch",
      object_id: `${page}@${CREATED}`,
      object_status: "active",
      created_at: CREATED,
      properties_checked: "0",
      failed: null,
      error: null,
      ...over,
    },
    checkedAt: T1,
  });

  /**
   * A `notion.create_page` of `t` that SUCCEEDED, with its snapshot (the account named when given)
   * and, unless `checks` is null, a verification run with these checks (default: a passing read).
   */
  const created = async (
    t: UndoTenant,
    opts: {
      account?: string;
      checks?: (page: string) => readonly CheckOutcome[] | null;
      type?: string;
    } = {},
  ): Promise<{ a: Action; page: string }> => {
    const page = randomUUID();
    const type = opts.type ?? "notion.create_page";
    const { snapshot, hash } = actionSnapshot({
      action_type: type,
      execution_mode: "delegated",
      org_id: t.org,
      agent_id: t.agent,
      payload_schema: "levyrail.notion_create_page.v1",
      payload: {
        parent: { kind: "page", id: randomUUID() },
        title: "Launch notes",
        properties: {},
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
    const checks = opts.checks === undefined ? [read(page)] : opts.checks(page);
    if (checks !== null) await verify(t, a, checks);
    return { a: await fx.read(a.id), page };
  };
  const agent = (t: UndoTenant): UndoPrincipal => ({
    kind: "agent",
    orgId: t.org,
    agentId: t.agent,
  });
  const input = (a: Action, k: string, over: Partial<ProposeUndoInput> = {}): ProposeUndoInput => ({
    actionId: a.id,
    idempotencyKey: k,
    summary: "wrong page",
    expiresAt: new Date(NOW.getTime() + HOUR),
    registry: REGISTRY,
    ...over,
  });
  const undo = (t: UndoTenant, p: UndoPrincipal, i: ProposeUndoInput) =>
    withOrg(pgx.app, t.org, (tx) => proposeUndo(tx, p, i, NOW));
  const refused = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      const x = e as { code?: string; reason?: string; scope?: string };
      return [
        x.code ?? (e instanceof KillSwitchActive ? "kill_switch" : "error"),
        x.reason ?? x.scope ?? null,
      ];
    }
    return ["proposed", null];
  };
  const hold = async (actionId: string) =>
    pgx.admin
      .select({ amount: costReservations.amountMicros, currency: modelOperations.currency })
      .from(modelOperations)
      .innerJoin(costReservations, eq(costReservations.operationId, modelOperations.id))
      .where(eq(modelOperations.actionId, actionId));

  it("an agent undoes its created page: the archive is built from the snapshot and the read, scope copied, a zero hold; a replay is the same undo", async () => {
    const account = randomUUID();
    const { a, page } = await created(ten.A, { account });
    const { a: b } = await created(ten.B);
    const r = await undo(ten.A, agent(ten.A), input(a, "x1"));
    expect([r.created, r.decision]).toEqual([true, "REQUIRE_APPROVAL"]);
    const u = await fx.read(r.actionId);
    expect({
      type: u.type,
      targetKind: u.targetKind,
      executionMode: u.executionMode,
      agentId: u.agentId,
      apiKeyId: u.apiKeyId,
      sandbox: u.sandbox,
      siteId: u.siteId,
      undoesActionId: u.undoesActionId,
      plannedChecks: u.plannedChecks,
      authorizationStatus: u.authorizationStatus,
      snapshotHash: u.snapshotHash,
    }).toEqual({
      type: "notion.archive_page",
      targetKind: "generic",
      executionMode: "delegated",
      agentId: a.agentId,
      apiKeyId: a.apiKeyId,
      sandbox: false,
      siteId: null,
      undoesActionId: a.id,
      plannedChecks: ["connector_read"],
      authorizationStatus: "PENDING",
      snapshotHash: r.snapshotHash,
    });
    const [s] = await pgx.admin
      .select()
      .from(actionSnapshots)
      .where(eq(actionSnapshots.actionId, u.id));
    expect(s?.hash).toBe(r.snapshotHash);
    expect(s?.content).toMatchObject({
      schema: ACTION_SNAPSHOT_SCHEMA,
      action_type: "notion.archive_page",
      payload: { page_id: page, account },
      undo: {
        undoes_action_id: a.id,
        original_snapshot_hash: a.snapshotHash,
        target_state: { object_id: `${page}@${CREATED}`, object_status: "active" },
        summary: "wrong page",
      },
    });
    // The hold of a zero estimate in the original's currency, and the job that ends the offer.
    expect(await hold(u.id)).toEqual([{ amount: 0n, currency: "USD" }]);
    const expire = await pgx.admin
      .select()
      .from(jobs)
      .where(and(eq(jobs.actionId, u.id), eq(jobs.kind, "expire")));
    expect(expire).toHaveLength(1);
    // Nothing changes on the original.
    expect(await fx.read(a.id)).toEqual(a);
    // A replay answers the stored undo; another summary under the key is a conflict.
    const again = await undo(ten.A, agent(ten.A), input(a, "x1"));
    expect([again.actionId, again.created]).toEqual([u.id, false]);
    expect(await refused(undo(ten.A, agent(ten.A), input(a, "x1", { summary: "other" })))).toEqual([
      "idempotency_conflict",
      null,
    ]);
    // One live undo per original, under any key.
    expect(await refused(undo(ten.A, agent(ten.A), input(a, "x2")))).toEqual(["undo_exists", null]);
    // Another org's original is not found, from the credential's org.
    expect(await refused(undo(ten.A, agent(ten.A), input(b, "x3")))).toEqual(["not_found", null]);
    expect((await undo(ten.B, agent(ten.B), input(b, "x1"))).created).toBe(true);
  });

  it("type_has_no_undo: no registry, a reverse not marked undo_only, a type with no reverse", async () => {
    const { a } = await created(ten.A);
    const { a: h } = await created(ten.A, { type: "http.request" });
    const notMarked = createRegistry([archive(false)]);
    const bare: ProposeUndoInput = {
      actionId: a.id,
      idempotencyKey: "t0",
      summary: null,
      expiresAt: new Date(NOW.getTime() + HOUR),
    };
    const cases: ProposeUndoInput[] = [
      bare,
      input(a, "t1", { registry: notMarked }),
      input(h, "t2"),
    ];
    for (const i of cases)
      expect(await refused(undo(ten.A, agent(ten.A), i))).toEqual([
        "not_undoable",
        "type_has_no_undo",
      ]);
    // Refusals write nothing.
    const rows = await pgx.admin.execute(
      sql`select count(*)::int as n from actions where undoes_action_id in (${a.id}::uuid, ${h.id}::uuid)`,
    );
    expect((rows as { rows: { n: number }[] }).rows[0]?.n).toBe(0);
  });

  it("no_known_target: no verification, a read that did not pass, an archived page, two reads, a stored account the reverse refuses", async () => {
    const cases = [
      await created(ten.A, { checks: () => null }),
      await created(ten.A, { checks: (p) => [read(p, {}, "fail")] }),
      await created(ten.A, { checks: (p) => [read(p, { object_status: "archived" })] }),
      await created(ten.A, { checks: (p) => [read(p), read(p)] }),
      await created(ten.A, { checks: (p) => [read(p, { object_id: "not-a-page@x" })] }),
      await created(ten.A, { account: "not-a-uuid" }),
      // The row's result and the evidence's own verdict must both say pass.
      await created(ten.A, { checks: (p) => [read(p, { verdict: "mismatch" })] }),
      await created(ten.B, { checks: (p) => [read(p, { verdict: "pass" }, "fail")] }),
    ];
    for (const [i, { a }] of cases.entries()) {
      const t = a.orgId === ten.B.org ? ten.B : ten.A;
      expect(await refused(undo(t, agent(t), input(a, `n${String(i)}`)))).toEqual([
        "not_undoable",
        "no_known_target",
      ]);
    }
  });

  it("the kill switch on the original's key, the expiry, and policy: ALLOW needs approval, DENY closes it without a hold", async () => {
    const t = await fx.undoTenant("PdPolicy");
    const [o1, o2, o3] = [(await created(t)).a, (await created(t)).a, (await created(t)).a];
    expect(
      await refused(undo(t, agent(t), input(o1, "e1", { expiresAt: new Date(NOW.getTime() - 1) }))),
    ).toEqual(["expired", null]);
    expect(
      await refused(
        undo(t, agent(t), input(o1, "e2", { maxExpiresAt: new Date(NOW.getTime() + 1000) })),
      ),
    ).toEqual(["expired", null]);
    let n = 0;
    const policy = (rules: unknown[]) =>
      withOrg(pgx.app, t.org, (tx) =>
        insertPolicyVersion(tx, {
          orgId: t.org,
          document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules },
          documentHash: hex(`policy:PdPolicy:${String(++n)}`),
          createdByUserId: t.user,
        }),
      );
    const rule = (id: string, effect: string) => ({
      id,
      effect,
      when: { action_type: ["notion.archive_page"] },
    });
    await policy([rule("allow-archive", "ALLOW")]);
    const r1 = await undo(t, agent(t), input(o1, "p1"));
    expect(r1.decision).toBe("REQUIRE_APPROVAL");
    expect((await fx.read(r1.actionId)).policyMatchedRules).toEqual(["allow-archive"]);
    await policy([rule("no-archive", "DENY")]);
    const r2 = await undo(t, agent(t), input(o2, "p2"));
    const u2 = await fx.read(r2.actionId);
    expect([r2.decision, u2.authorizationStatus]).toEqual(["DENY", "DENIED"]);
    expect(await hold(u2.id)).toEqual([]);
    const noJob = await pgx.admin
      .select()
      .from(jobs)
      .where(and(eq(jobs.actionId, u2.id), eq(jobs.kind, "expire")));
    expect(noJob).toEqual([]);
    await policy([]);
    await setKillSwitch(pgx.app, t.org, {
      userId: t.user,
      scope: "api_key",
      apiKeyId: o3.apiKeyId,
      state: "on",
      reason: "stop",
    });
    expect(await refused(undo(t, agent(t), input(o3, "k1")))).toEqual(["kill_switch", "api_key"]);
  });
  it("the quota is taken as for any proposal: a used-up quota refuses and writes nothing", async () => {
    const t = await fx.undoTenant("PdQuota");
    const { a } = await created(t);
    expect(await refused(undo(t, agent(t), input(a, "q1", { dailyActionLimit: 0 })))).toEqual([
      "quota_exceeded",
      null,
    ]);
    expect((await undo(t, agent(t), input(a, "q2", { dailyActionLimit: 100 }))).created).toBe(true);
  });
});
