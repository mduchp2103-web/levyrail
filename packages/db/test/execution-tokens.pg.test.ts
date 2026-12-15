// REAL POSTGRES: migrations 0052 and 0053 (LEV-012 S5, docs/lev-012/spec.md §7.1 and §7.2;
// ADR-007 §2.3–§2.4, ADR-008 §2.5) under role levyrail_app. Two tenants without a parent, each
// with its own site, two agents, a user, a USD budget and its own API keys.
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  ExecutionTokenError,
  type HeldJob,
  type IssuedExecutionToken,
  actionAgents,
  actionEvents,
  actions,
  apiKeys,
  budgets,
  claimJobs,
  costEvents,
  costReservations,
  executionTokens,
  issueExecutionToken,
  jobs,
  modelOperations,
  publishAttempts,
  readExecutionTokenBinding,
  runActionExpiry,
  runTokenExpiry,
  setKillSwitch,
  withOrg,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  hex,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
type K = "A" | "B";
type KeyName = "A1" | "A2" | "AH" | "AX" | "B1";

describePg("execution tokens (0052, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string }>;
  const keys = {} as Record<KeyName, string>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 4, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "" };
    }
    const [other] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: ten.A.org, name: "other" })
      .returning();
    const principals: Record<KeyName, { k: K; agentId?: string; userId?: string }> = {
      A1: { k: "A", agentId: ten.A.agent },
      A2: { k: "A", agentId: ten.A.agent },
      AH: { k: "A", userId: ten.A.user },
      AX: { k: "A", agentId: other?.id ?? "" },
      B1: { k: "B", agentId: ten.B.agent },
    };
    for (const [name, p] of Object.entries(principals)) {
      const [row] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: ten[p.k].org,
          prefix: `lr_test_et0000${name.toLowerCase()}`,
          secretHash: hex(name),
          scopes: ["actions:write"],
          ...(p.agentId === undefined ? {} : { agentId: p.agentId }),
          ...(p.userId === undefined ? {} : { userId: p.userId }),
        })
        .returning({ id: apiKeys.id });
      keys[name as KeyName] = row?.id ?? "";
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  interface Ready {
    action: string;
    snapshotHash: string;
    op: string;
    reservation: string;
  }
  /** A delegated action of tenant k with its hold; AUTHORIZED unless `approve` is false. */
  const ready = (
    k: K,
    o: { key?: KeyName; approve?: boolean; holdMs?: number; expiresAt?: Date } = {},
  ): Promise<Ready> =>
    withOrg(app, ten[k].org, async (tx) => {
      const name = `a${String(++n)}`;
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: ten[k].org,
          type: "http.request",
          agentId: ten[k].agent,
          apiKeyId: keys[o.key ?? (k === "A" ? "A1" : "B1")],
          idempotencyKey: name,
          fingerprint: hex(name),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${name}`),
          expiresAt: o.expiresAt ?? new Date(T0.getTime() + HOUR),
        })
        .returning();
      if (a === undefined) throw new Error("no action");
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          kind: "action",
          actionId: a.id,
          currency: "USD",
          costCapMicros: 1_000n,
        })
        .returning();
      const [r] = await tx
        .insert(costReservations)
        .values({
          orgId: ten[k].org,
          budgetId: ten[k].budget,
          operationId: op?.id ?? "",
          amountMicros: 1_000n,
          expiresAt: new Date(Date.now() + (o.holdMs ?? HOUR)),
        })
        .returning();
      if (o.approve !== false) await authorize(tx, ten[k], a);
      return {
        action: a.id,
        snapshotHash: a.snapshotHash,
        op: op?.id ?? "",
        reservation: r?.id ?? "",
      };
    });
  /** A whole second, `s` seconds after the current one. */
  const inSeconds = (s: number) => new Date(Math.floor(Date.now() / 1000) * 1000 + s * 1000);
  const input = (h: Ready, key: KeyName, over: Record<string, unknown> = {}) => ({
    actionId: h.action,
    tokenId: crypto.randomUUID(),
    apiKeyId: keys[key],
    kid: "k1",
    tokenHash: hex(`token:${String(++n)}`),
    expiresAt: inSeconds(300),
    idempotencyKey: `idem-${String(++n)}`,
    ...over,
  });
  const issue = (k: K, h: Ready, key: KeyName, over: Record<string, unknown> = {}) =>
    withOrg(app, ten[k].org, (tx) => issueExecutionToken(tx, input(h, key, over)));
  const errorOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e instanceof ExecutionTokenError ? `${e.code}: ${e.detail}` : `other: ${String(e)}`;
    }
    return "succeeded";
  };
  /** Everything an issue writes, for one action, read by the owner. */
  const written = async (h: Ready) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, h.action));
    const [r] = await pgx.admin
      .select()
      .from(costReservations)
      .where(eq(costReservations.id, h.reservation));
    return {
      execution: a?.executionStatus,
      hold: r?.status,
      tokens: (
        await pgx.admin.select().from(executionTokens).where(eq(executionTokens.actionId, h.action))
      ).length,
      events: (
        await pgx.admin
          .select()
          .from(actionEvents)
          .where(and(eq(actionEvents.actionId, h.action), eq(actionEvents.axis, "execution")))
      ).length,
      jobs: (await pgx.admin.select().from(jobs).where(eq(jobs.actionId, h.action))).filter(
        (j) => j.kind !== "receipt_sign" && j.kind !== "receipt_resign",
      ).length,
      costEvents: (
        await pgx.admin.select().from(costEvents).where(eq(costEvents.operationId, h.op))
      ).length,
    };
  };
  const NOTHING = {
    execution: "NOT_STARTED",
    hold: "RESERVED",
    tokens: 0,
    events: 0,
    jobs: 0,
    costEvents: 0,
  };
  const ISSUED = {
    execution: "DISPATCHING",
    hold: "PENDING",
    tokens: 1,
    events: 1,
    jobs: 1,
    costEvents: 1,
  };
  const setSwitch = (k: K, state: "on" | "off", key: KeyName | null = null) =>
    setKillSwitch(app, ten[k].org, {
      userId: ten[k].user,
      scope: key === null ? "org" : "api_key",
      apiKeyId: key === null ? null : keys[key],
      state,
      reason: "test",
    });

  it("issue writes the token row, the execution event, the cost event and the expiry job together", async () => {
    for (const k of ["A", "B"] as const) {
      const key = k === "A" ? "A1" : "B1";
      const h = await ready(k);
      expect(
        await withOrg(app, ten[k].org, (tx) => readExecutionTokenBinding(tx, h.action)),
      ).toEqual({
        actionId: h.action,
        orgId: ten[k].org,
        snapshotHash: h.snapshotHash,
        reservationId: h.reservation,
      });
      const expiresAt = inSeconds(600); // the longest life: exactly 600 s after the current second
      const tokenId = crypto.randomUUID();
      const before = Date.now();
      const t = await issue(k, h, key, { tokenId, expiresAt, tokenHash: hex(`t:${k}`) });
      expect(t).toMatchObject({
        tokenId,
        actionId: h.action,
        orgId: ten[k].org,
        snapshotHash: h.snapshotHash,
        reservationId: h.reservation,
        kid: "k1",
        expiresAt,
        redeemedAt: null,
        revokedAt: null,
        replayed: false,
      });
      expect(Math.abs(t.issuedAt.getTime() - before)).toBeLessThan(5_000); // the database clock
      expect(await written(h)).toEqual(ISSUED);
      const [row] = await pgx.admin
        .select()
        .from(executionTokens)
        .where(eq(executionTokens.id, tokenId));
      expect(row).toMatchObject({
        tokenHash: hex(`t:${k}`),
        apiKeyId: keys[key],
        orgId: ten[k].org,
      });
      const [ev] = await pgx.admin
        .select()
        .from(actionEvents)
        .where(and(eq(actionEvents.actionId, h.action), eq(actionEvents.axis, "execution")));
      expect(ev).toMatchObject({
        fromStatus: "NOT_STARTED",
        toStatus: "DISPATCHING",
        source: "token",
        actorKind: "system",
      });
      const [job] = await pgx.admin.select().from(jobs).where(eq(jobs.actionId, h.action));
      expect(job).toMatchObject({
        kind: "token_expiry",
        status: "queued",
        runAfter: expiresAt,
        orgId: ten[k].org,
      });
    }
  });

  it("each missing precondition refuses and writes nothing", async () => {
    // Not authorized.
    const pending = await ready("A", { approve: false });
    expect(await errorOf(issue("A", pending, "A1"))).toBe(
      "action_not_executable: authorization is PENDING",
    );
    expect(await written(pending)).toEqual(NOTHING);
    // A managed action.
    const managed = await withOrg(app, ten.A.org, async (tx) => {
      const a = await action(tx, ten.A, await workflow(tx, ten.A, "managed"), "managed");
      await authorize(tx, ten.A, a);
      return a;
    });
    expect(
      await errorOf(
        issue("A", { action: managed.id, snapshotHash: "", op: "", reservation: "" }, "A1"),
      ),
    ).toBe("action_not_executable: the action is managed");
    expect(
      await withOrg(app, ten.A.org, (tx) => readExecutionTokenBinding(tx, managed.id)),
    ).toBeNull();
    // A human key, and a key of another agent of the same org: the generic answer.
    const h = await ready("A");
    for (const key of ["AH", "AX"] as const)
      expect(await errorOf(issue("A", h, key))).toBe("action_not_found: no such action");
    // A revoked agent key.
    const [gone] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: ten.A.org,
        prefix: "lr_test_et0000gn",
        secretHash: hex("gone"),
        scopes: ["actions:write"],
        agentId: ten.A.agent,
      })
      .returning({ id: apiKeys.id });
    await withOrg(app, ten.A.org, (tx) =>
      tx.execute(sql`select revoke_api_key(${gone?.id ?? ""}::uuid, now())`),
    );
    expect(
      await errorOf(
        withOrg(app, ten.A.org, (tx) =>
          issueExecutionToken(tx, { ...input(h, "A1"), apiKeyId: gone?.id ?? "" }),
        ),
      ),
    ).toBe("action_not_found: no such action");
    // A blocked budget.
    await pgx.admin.execute(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${ten.A.budget}`,
    );
    expect(await errorOf(issue("A", h, "A1"))).toBe("budget_blocked: the budget is blocked");
    await pgx.admin.execute(
      sql`update budgets set blocked_at = null, blocked_reason = null where id = ${ten.A.budget}`,
    );
    expect(await written(h)).toEqual(NOTHING);
    // An expired hold and an expired action (the database clock, not a fake one).
    const shortHold = await ready("A", { holdMs: 1_000 });
    const shortAction = await ready("A", { expiresAt: new Date(Date.now() + 1_000) });
    await new Promise((r) => setTimeout(r, 1_300));
    expect(await errorOf(issue("A", shortHold, "A1"))).toBe("hold_expired: the hold has expired");
    expect(await errorOf(issue("A", shortAction, "A1"))).toBe(
      "action_not_executable: the action has expired",
    );
    for (const x of [shortHold, shortAction]) expect(await written(x)).toEqual(NOTHING);
    // No org in the session.
    await expectDbError(
      app.execute(
        sql`select * from issue_execution_token(${h.action}::uuid, gen_random_uuid(), ${keys.A1}::uuid, 'k1', ${hex("x")}, now() + interval '5 seconds', 'i')`,
      ),
      /action_not_found: no org in the session/,
    );
    // And with everything in place it is issued.
    await issue("A", h, "A1");
    expect(await written(h)).toEqual(ISSUED);
  });

  it("one token ever: concurrent issues with different keys → one row; none after expiry or UNKNOWN", async () => {
    const h = await ready("A");
    const soon = { expiresAt: inSeconds(2) };
    const both = await Promise.allSettled([issue("A", h, "A1", soon), issue("A", h, "A2", soon)]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = both.find((r) => r.status === "rejected");
    expect(await errorOf(Promise.reject(lost?.reason as Error))).toMatch(/^token_already_issued:/);
    expect(await written(h)).toEqual(ISSUED);
    await new Promise((r) => setTimeout(r, 3_100));
    expect(await errorOf(issue("A", h, "A1"))).toMatch(/^token_already_issued:/);
    expect((await written(h)).tokens).toBe(1);
    // The end of an expired token (S5b writes it from the token_expiry job). After FAILED: S7.
    await withOrg(app, ten.A.org, (tx) =>
      tx.insert(actionEvents).values({
        orgId: ten.A.org,
        actionId: h.action,
        axis: "execution",
        fromStatus: "DISPATCHING",
        toStatus: "UNKNOWN",
        actorKind: "system",
        source: "token_expiry",
        reason: "token_expired",
        occurredAt: new Date(),
      }),
    );
    expect(await errorOf(issue("A", h, "A1"))).toMatch(/^token_already_issued:/);
    expect((await written(h)).tokens).toBe(1);
  });

  it("replay: the same idempotency key returns the stored row and writes nothing", async () => {
    const h = await ready("B");
    const first = await issue("B", h, "B1", { idempotencyKey: "same" });
    const again = await issue("B", h, "B1", {
      idempotencyKey: "same",
      tokenId: crypto.randomUUID(),
      tokenHash: hex("another"),
      expiresAt: inSeconds(10),
      kid: "k2",
    });
    expect(again).toEqual({ ...first, replayed: true });
    expect(await written(h)).toEqual(ISSUED);
  });

  it("lifetime: in the past, beyond 600 s or not a whole second is refused, on the database clock", async () => {
    const h = await ready("A");
    for (const expiresAt of [
      inSeconds(-1),
      inSeconds(0),
      inSeconds(602),
      new Date(inSeconds(30).getTime() + 500),
    ])
      expect(await errorOf(issue("A", h, "A1", { expiresAt }))).toMatch(/^token_lifetime:/);
    // A transaction that began while the expiry was still ahead.
    const late = withOrg(app, ten.A.org, async (tx) => {
      const expiresAt = inSeconds(1);
      await tx.execute(sql`select count(*) from actions`);
      await new Promise((r) => setTimeout(r, 2_100));
      return issueExecutionToken(tx, input(h, "A1", { expiresAt }));
    });
    expect(await errorOf(late)).toMatch(/^token_lifetime:/);
    expect(await written(h)).toEqual(NOTHING);
  });

  it("tenant: no issue across tenants, no foreign rows, nobody reads token_hash, no direct write", async () => {
    const a = await ready("A");
    const b = await ready("B");
    // A for B's action; A for its own action with B's key; B's key naming A's action from B.
    expect(await errorOf(issue("A", b, "A1"))).toBe("action_not_found: no such action");
    expect(await errorOf(issue("A", a, "B1"))).toBe("action_not_found: no such action");
    expect(await errorOf(issue("B", a, "B1"))).toBe("action_not_found: no such action");
    expect(
      await withOrg(app, ten.A.org, (tx) => readExecutionTokenBinding(tx, b.action)),
    ).toBeNull();
    for (const x of [a, b]) expect(await written(x)).toEqual(NOTHING);
    await issue("A", a, "A1");
    const tb = await issue("B", b, "B1");
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, (tx) =>
        queryRows<{ org_id: string }>(tx, sql`select org_id from execution_tokens`),
      );
      expect(new Set(seen.map((r) => r.org_id))).toEqual(new Set([ten[k].org]));
    }
    for (const q of [
      sql`select token_hash from execution_tokens`,
      sql`select * from execution_tokens`,
      sql`insert into execution_tokens (id, org_id, action_id, snapshot_hash, reservation_id, api_key_id, kid, token_hash, idempotency_key, issued_at, expires_at)
          values (gen_random_uuid(), ${ten.B.org}, ${b.action}, ${b.snapshotHash}, ${b.reservation}, ${keys.B1}, 'k1', ${hex("f")}, 'i', now(), date_trunc('second', now()) + interval '60 seconds')`,
      sql`update execution_tokens set revoked_at = now() where id = ${tb.tokenId}`,
      sql`delete from execution_tokens where id = ${tb.tokenId}`,
    ])
      await expectDbError(
        withOrg(app, ten.B.org, (tx) => tx.execute(q)),
        /permission denied/,
      );
    // The owner cannot rewrite or remove a row either; redeemed_at is set once.
    for (const q of [
      sql`update execution_tokens set expires_at = expires_at + interval '1 second' where id = ${tb.tokenId}`,
      sql`update execution_tokens set token_hash = ${hex("z")} where id = ${tb.tokenId}`,
      sql`delete from execution_tokens where id = ${tb.tokenId}`,
    ])
      await expectDbError(pgx.admin.execute(q), /only gains redeemed_at or revoked_at/);
    await pgx.admin.execute(
      sql`update execution_tokens set redeemed_at = clock_timestamp() where id = ${tb.tokenId}`,
    );
    for (const q of [
      sql`update execution_tokens set redeemed_at = null where id = ${tb.tokenId}`,
      sql`update execution_tokens set redeemed_at = clock_timestamp() where id = ${tb.tokenId}`,
    ])
      await expectDbError(pgx.admin.execute(q), /only gains redeemed_at or revoked_at/);
    const grants = await queryRows<{ role: string; ok: boolean }>(
      pgx.admin,
      sql`select r as role, has_function_privilege(r, 'issue_execution_token(uuid, uuid, uuid, text, text, timestamptz, text)', 'EXECUTE') as ok
          from unnest(array['public', 'levyrail_auth', 'levyrail_app']) r order by 1`,
    );
    expect(grants.map((g) => `${g.role} ${String(g.ok)}`)).toEqual([
      "levyrail_app true",
      "levyrail_auth false",
      "public false",
    ]);
  });

  it("a token row is bound by the database: the action's snapshot, its own hold, an agent key of its agent", async () => {
    const a = await ready("A");
    const other = await ready("A");
    const row = (over: Record<string, unknown>) =>
      pgx.admin.insert(executionTokens).values({
        orgId: ten.A.org,
        actionId: a.action,
        snapshotHash: a.snapshotHash,
        reservationId: a.reservation,
        apiKeyId: keys.A1,
        kid: "k1",
        tokenHash: hex(`forged:${String(++n)}`),
        idempotencyKey: "i",
        issuedAt: new Date(),
        expiresAt: inSeconds(60),
        ...over,
      });
    await expectDbError(
      row({ snapshotHash: hex("other") }),
      /bound to the snapshot of a delegated action/,
    );
    await expectDbError(row({ reservationId: other.reservation }), /not the hold of this action/);
    for (const key of ["AH", "AX"] as const)
      await expectDbError(row({ apiKeyId: keys[key] }), /not an agent key of the action's agent/);
    await expectDbError(row({ apiKeyId: keys.B1 }), /cross-tenant reference/);
    await expectDbError(row({ expiresAt: inSeconds(700) }), /execution_tokens_lifetime/);
    await expectDbError(row({ revokedAt: new Date() }), /neither redeemed nor revoked/);
    expect((await written(a)).tokens).toBe(0);
  });

  it("transitions: a delegated action is never queued or dispatched, and starts only with its token", async () => {
    const h = await ready("A");
    const row = { id: h.action, snapshotHash: h.snapshotHash };
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => queue(tx, ten.A, row)),
      /execution NOT_STARTED → QUEUED is not allowed/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx
          .insert(jobs)
          .values({ orgId: ten.A.org, kind: "dispatch", actionId: h.action, runAfter: T0 }),
      ),
      /a dispatch job does not fit this action's execution mode/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(publishAttempts).values({
          orgId: ten.A.org,
          actionId: h.action,
          attemptNo: 1,
          siteId: ten.A.site,
          postId: "1",
          snapshotHash: h.snapshotHash,
          startedAt: T0,
        }),
      ),
      /only a managed cms_post action/,
    );
    // A forged start: the event with source 'token' but no token row of this transaction.
    const forged = (source: string) =>
      withOrg(app, ten.A.org, async (tx) => {
        await tx
          .insert(jobs)
          .values({ orgId: ten.A.org, kind: "token_expiry", actionId: h.action, runAfter: T0 });
        await tx.insert(actionEvents).values({
          orgId: ten.A.org,
          actionId: h.action,
          axis: "execution",
          fromStatus: "NOT_STARTED",
          toStatus: "DISPATCHING",
          actorKind: "system",
          source,
          occurredAt: new Date(),
        });
      });
    for (const source of ["token", "dispatch"])
      await expectDbError(forged(source), /execution NOT_STARTED → DISPATCHING is not allowed/);
    expect(await written(h)).toEqual(NOTHING);
    // A managed action never has a token_expiry job; its own path is unchanged.
    const managed = await withOrg(app, ten.A.org, async (tx) => {
      const a = await action(tx, ten.A, await workflow(tx, ten.A, "managed-2"), "managed-2");
      await authorize(tx, ten.A, a);
      return a;
    });
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx
          .insert(jobs)
          .values({ orgId: ten.A.org, kind: "token_expiry", actionId: managed.id, runAfter: T0 }),
      ),
      /a token_expiry job does not fit this action's execution mode/,
    );
    await withOrg(app, ten.A.org, (tx) => queue(tx, ten.A, managed));
    const [m] = await pgx.admin.select().from(actions).where(eq(actions.id, managed.id));
    expect(m?.executionStatus).toBe("QUEUED");
  });

  it("a delegated DISPATCHING action without an open token_expiry job fails at commit", async () => {
    const h = await ready("B");
    await issue("B", h, "B1", { expiresAt: inSeconds(2) });
    const [job] = await pgx.admin.select().from(jobs).where(eq(jobs.actionId, h.action));
    for (const status of ["cancelled", "done"])
      await expectDbError(
        withOrg(app, ten.B.org, (tx) =>
          tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, ${status}, null)`),
        ),
        /DISPATCHING without an open token_expiry job/,
      );
    expect(await written(h)).toEqual(ISSUED);
    // Closing the job together with the end of the execution (the token has expired) is accepted.
    await new Promise((r) => setTimeout(r, 3_100));
    await withOrg(app, ten.B.org, async (tx) => {
      await tx.insert(actionEvents).values({
        orgId: ten.B.org,
        actionId: h.action,
        axis: "execution",
        fromStatus: "DISPATCHING",
        toStatus: "UNKNOWN",
        actorKind: "system",
        source: "token_expiry",
        reason: "token_expired",
        occurredAt: new Date(),
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'done', null)`);
    });
  });

  it("kill switch: issue is refused under each scope and writes nothing; a replay still answers", async () => {
    const byA1 = await ready("A", { key: "A1" });
    const byA2 = await ready("A", { key: "A2" });
    const b = await ready("B");
    const stored = await ready("A", { key: "A2" });
    const first = await issue("A", stored, "A2", { idempotencyKey: "kept" });
    // One key of A: tokens asked with it, and tokens for actions it proposed.
    await setSwitch("A", "on", "A1");
    expect(await errorOf(issue("A", byA2, "A1"))).toMatch(/^kill_switch_active:.*api_key/);
    expect(await errorOf(issue("A", byA1, "A2"))).toMatch(/^kill_switch_active:.*api_key/);
    for (const x of [byA1, byA2]) expect(await written(x)).toEqual(NOTHING);
    const other = await ready("A", { key: "A2" });
    await issue("A", other, "A2"); // A's other key is uncovered
    await setSwitch("A", "off", "A1");
    // The org.
    await setSwitch("A", "on");
    expect(await errorOf(issue("A", byA2, "A2"))).toMatch(/^kill_switch_active:.*org/);
    expect(await written(byA2)).toEqual(NOTHING);
    const replay = await issue("A", stored, "A2", { idempotencyKey: "kept" });
    expect(replay).toMatchObject({ tokenId: first.tokenId, replayed: true });
    expect(replay.revokedAt).not.toBeNull();
    await issue("B", b, "B1"); // the other tenant is unaffected
    await setSwitch("A", "off");
    // Global.
    const b2 = await ready("B");
    await pgx.admin.execute(sql`select set_global_kill_switch('on', 'ops:test', 'maintenance')`);
    try {
      expect(await errorOf(issue("A", byA2, "A2"))).toMatch(/^kill_switch_active:.*global/);
      expect(await errorOf(issue("B", b2, "B1"))).toMatch(/^kill_switch_active:.*global/);
    } finally {
      await pgx.admin.execute(sql`select set_global_kill_switch('off', 'ops:test', 'done')`);
    }
    for (const x of [byA2, b2]) expect(await written(x)).toEqual(NOTHING);
    await issue("A", byA2, "A2");
    await issue("B", b2, "B1");
  });

  it("kill switch on revokes the live tokens of its scope, once, and only those", async () => {
    const revokedAt = async (t: IssuedExecutionToken) =>
      (await pgx.admin.select().from(executionTokens).where(eq(executionTokens.id, t.tokenId)))[0]
        ?.revokedAt ?? null;
    const a1 = await issue("A", await ready("A", { key: "A1" }), "A1");
    const a2 = await issue("A", await ready("A", { key: "A2" }), "A2");
    const proposedByA1 = await issue("A", await ready("A", { key: "A1" }), "A2");
    const b = await issue("B", await ready("B"), "B1");
    const redeemed = await issue("A", await ready("A", { key: "A1" }), "A1");
    await pgx.admin.execute(
      sql`update execution_tokens set redeemed_at = clock_timestamp() where id = ${redeemed.tokenId}`,
    );
    await setSwitch("A", "on", "A1");
    expect(await revokedAt(a1)).not.toBeNull();
    expect(await revokedAt(proposedByA1)).not.toBeNull();
    for (const t of [a2, b, redeemed]) expect(await revokedAt(t)).toBeNull();
    const firstStamp = await revokedAt(a1);
    await setSwitch("A", "on"); // the org: the rest of A; an already revoked token keeps its time
    expect(await revokedAt(a2)).not.toBeNull();
    expect(await revokedAt(a1)).toEqual(firstStamp);
    expect(await revokedAt(redeemed)).toBeNull();
    expect(await revokedAt(b)).toBeNull();
    await setSwitch("A", "off");
    await setSwitch("A", "off", "A1");
    expect(await revokedAt(a2)).not.toBeNull(); // "off" restores nothing
    await pgx.admin.execute(sql`select set_global_kill_switch('on', 'ops:test', 'maintenance')`);
    await pgx.admin.execute(sql`select set_global_kill_switch('off', 'ops:test', 'done')`);
    expect(await revokedAt(b)).not.toBeNull();
  });

  it("race: an issue that is open when the switch is set commits first and is revoked by it", async () => {
    const h = await ready("A", { key: "A2" });
    let token: IssuedExecutionToken | undefined;
    const open = withOrg(app, ten.A.org, async (tx) => {
      token = await issueExecutionToken(tx, input(h, "A2"));
      await new Promise((r) => setTimeout(r, 700)); // holds the shared lock of A's scope
    });
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    await setSwitch("A", "on"); // waits for the open issue
    expect(Date.now() - started).toBeGreaterThan(300);
    await open;
    try {
      const [row] = await pgx.admin
        .select()
        .from(executionTokens)
        .where(eq(executionTokens.id, token?.tokenId ?? ""));
      // Never: "on" committed while a token that read "off" stays live.
      expect(row?.revokedAt).not.toBeNull();
      const next = await ready("A", { key: "A2" });
      expect(await errorOf(issue("A", next, "A2"))).toMatch(/^kill_switch_active:/);
    } finally {
      await setSwitch("A", "off");
    }
  });

  // ── S5b (migration 0053): §7.2 items 8–10 ──────────────────────────────────────────────────
  const AHEAD = Date.now() + 24 * HOUR; // a worker clock far ahead of the database's
  /** Claims the due expiry jobs as a worker whose clock reads `at`; returns the one of `h`. */
  const claim = async (h: Ready, at: Date): Promise<HeldJob> => {
    const got = await claimJobs(app, at, 60, 1_000, ["token_expiry", "expire"]);
    const j = got.find((x) => x.actionId === h.action);
    if (j === undefined) throw new Error("the job was not handed out");
    return j;
  };
  const call = (k: K, fn: "expire_execution_token" | "expire_action", actionId: string) =>
    withOrg(app, ten[k].org, async (tx) => {
      const r = await tx.execute(sql`select ${sql.raw(fn)}(${actionId}::uuid) as r`);
      return (r as { rows: { r: string }[] }).rows[0]?.r;
    });
  const event = (k: K, h: Ready, to: string, over: Record<string, unknown> = {}) =>
    withOrg(app, ten[k].org, (tx) =>
      tx.insert(actionEvents).values({
        orgId: ten[k].org,
        actionId: h.action,
        axis: "execution",
        fromStatus: "DISPATCHING",
        toStatus: to,
        actorKind: "system",
        source: "token_expiry",
        reason: "token_expired",
        occurredAt: new Date(),
        ...over,
      }),
    );
  const lastEvent = async (h: Ready) =>
    (
      await pgx.admin
        .select()
        .from(actionEvents)
        .where(eq(actionEvents.actionId, h.action))
        .orderBy(desc(actionEvents.seq))
    )[0];
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("token expiry: the job ends an unreported token UNKNOWN once; a live token is left alone; the hold stays PENDING", async () => {
    const h = await ready("A");
    await issue("A", h, "A1", { expiresAt: inSeconds(2) });
    const live = await ready("B");
    await issue("B", live, "B1");
    // The worker's clock is ahead: the job is handed out, but the database clock decides.
    const early = await claim(h, new Date(AHEAD));
    expect(await withOrg(app, ten.A.org, (tx) => runTokenExpiry(tx, early, new Date(AHEAD)))).toBe(
      "not_due",
    );
    expect(await written(h)).toEqual(ISSUED);
    // Nobody ends a live token by hand: not UNKNOWN, not with a false reason, not as an outcome.
    for (const [to, over] of [
      ["UNKNOWN", {}],
      ["UNKNOWN", { reason: "token_revoked" }],
      ["UNKNOWN", { reason: null }],
      ["SUCCEEDED", { source: "report", reason: null }],
      ["FAILED", { source: "dispatch", reason: null }],
    ] as const)
      await expectDbError(event("B", live, to, over), /execution DISPATCHING → \w+ is not allowed/);
    // Another tenant's token and job: unknown.
    await expectDbError(call("A", "expire_execution_token", live.action), /^action_not_found:/);
    const foreign = await claim(live, new Date(AHEAD + 10 * 60_000));
    expect(
      await withOrg(app, ten.A.org, (tx) => runTokenExpiry(tx, foreign, new Date(AHEAD))),
    ).toBe("claim_lost");
    expect(await written(live)).toEqual(ISSUED);

    await wait(3_100);
    // An expired token is not ended under a false reason, or by anyone but the system.
    await expectDbError(event("A", h, "UNKNOWN", { reason: "token_revoked" }), /is not allowed/);
    await expectDbError(
      event("A", h, "UNKNOWN", { actorKind: "user", actorId: ten.A.user }),
      /is not allowed/,
    );
    await expectDbError(event("A", h, "FAILED"), /is not allowed/);
    // Two workers hold the same job (the second claimed it after the first's lease ran out).
    const stale = early;
    const job = await claim(h, new Date(AHEAD + 20 * 60_000));
    const at = new Date(AHEAD + 20 * 60_000);
    const runs = await Promise.all([
      withOrg(app, ten.A.org, (tx) => runTokenExpiry(tx, job, at)),
      withOrg(app, ten.A.org, (tx) => runTokenExpiry(tx, job, at)),
      withOrg(app, ten.A.org, (tx) => runTokenExpiry(tx, stale, at)),
    ]);
    expect([...runs].sort()).toEqual(["claim_lost", "claim_lost", "expired"]);
    expect(await call("A", "expire_execution_token", h.action)).toBe("noop");
    expect(await written(h)).toEqual({ ...ISSUED, execution: "UNKNOWN", events: 2 });
    expect(await lastEvent(h)).toMatchObject({
      toStatus: "UNKNOWN",
      source: "token_expiry",
      reason: "token_expired",
      actorKind: "system",
    });
    const [done] = await pgx.admin
      .select()
      .from(jobs)
      .where(and(eq(jobs.actionId, h.action), eq(jobs.kind, "token_expiry")));
    expect(done?.status).toBe("done");
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, h.action));
    expect(a).toMatchObject({ closedAt: null, evidenceLevel: null });

    // A revoked token ends the same way, with its own reason; without a claim two calls → one event.
    await setSwitch("B", "on");
    await setSwitch("B", "off");
    const both = await Promise.all([
      call("B", "expire_execution_token", live.action),
      call("B", "expire_execution_token", live.action),
    ]);
    expect([...both].sort()).toEqual(["noop", "revoked"]);
    expect(await written(live)).toEqual({ ...ISSUED, execution: "UNKNOWN", events: 2 });
    expect(await lastEvent(live)).toMatchObject({
      reason: "token_revoked",
      source: "token_expiry",
    });
    // The job of an execution that has already ended is closed without a second event.
    const late = await claim(live, new Date(AHEAD + 30 * 60_000));
    expect(
      await withOrg(app, ten.B.org, (tx) =>
        runTokenExpiry(tx, late, new Date(AHEAD + 30 * 60_000)),
      ),
    ).toBe("noop");
    expect(await written(live)).toEqual({ ...ISSUED, execution: "UNKNOWN", events: 2 });
    // A managed action has no token to expire.
    const managed = await withOrg(app, ten.A.org, async (tx) =>
      action(tx, ten.A, await workflow(tx, ten.A, "managed-3"), "managed-3"),
    );
    await expectDbError(call("A", "expire_execution_token", managed.id), /^action_not_found:/);
  });

  it("expire_action: an unexecuted action ends EXPIRED and its hold is released once; not after a token", async () => {
    const soon = () => new Date(Date.now() + 1_500);
    const approved = await ready("A", { expiresAt: soon() });
    const pending = await ready("B", { expiresAt: soon(), approve: false });
    const tokened = await ready("A", { expiresAt: soon() });
    await issue("A", tokened, "A1");
    const later = await ready("B");
    for (const [k, h] of [
      ["A", approved],
      ["B", pending],
      ["A", tokened],
      ["B", later],
    ] as const)
      await withOrg(app, ten[k].org, (tx) =>
        tx
          .insert(jobs)
          .values({ orgId: ten[k].org, kind: "expire", actionId: h.action, runAfter: new Date() }),
      );
    expect(await call("A", "expire_action", approved.action)).toBe("not_due");
    expect(await written(approved)).toEqual({ ...NOTHING, jobs: 1 });
    await wait(2_000);
    await expectDbError(call("A", "expire_action", pending.action), /^action_not_found:/);
    const at = new Date(AHEAD + 40 * 60_000);
    // Two workers without a common claim: one event, one release.
    const both = await Promise.all([
      call("A", "expire_action", approved.action),
      call("A", "expire_action", approved.action),
    ]);
    expect([...both].sort()).toEqual(["expired", "noop"]);
    const jobOfPending = await claim(pending, at);
    expect(await withOrg(app, ten.B.org, (tx) => runActionExpiry(tx, jobOfPending, at))).toBe(
      "expired",
    );
    expect(await withOrg(app, ten.B.org, (tx) => runActionExpiry(tx, jobOfPending, at))).toBe(
      "claim_lost",
    );
    for (const h of [approved, pending]) {
      expect(await written(h)).toEqual({ ...NOTHING, hold: "RELEASED", jobs: 1, costEvents: 1 });
      const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, h.action));
      expect(a?.authorizationStatus).toBe("EXPIRED");
      expect(a?.closedAt).not.toBeNull();
      expect(await lastEvent(h)).toMatchObject({
        axis: "authorization",
        toStatus: "EXPIRED",
        source: "expire",
        actorKind: "system",
      });
    }
    // A token was issued: the action is not expired; its token's own expiry ends it.
    // (Its job was handed out above with the others; this claim follows the end of that lease.)
    const jobOfTokened = await claim(tokened, new Date(at.getTime() + 2 * 60_000));
    expect(
      await withOrg(app, ten.A.org, (tx) =>
        runActionExpiry(tx, jobOfTokened, new Date(at.getTime() + 2 * 60_000)),
      ),
    ).toBe("noop");
    expect(await written(tokened)).toEqual({ ...ISSUED, jobs: 2 });
    // Not yet due on the database clock: nothing, and the job stays open.
    const jobOfLater = await claim(later, new Date(AHEAD + 50 * 60_000));
    expect(
      await withOrg(app, ten.B.org, (tx) =>
        runActionExpiry(tx, jobOfLater, new Date(AHEAD + 50 * 60_000)),
      ),
    ).toBe("not_due");
    expect(await written(later)).toEqual({ ...NOTHING, jobs: 1 });
    const [open] = await pgx.admin.select().from(jobs).where(eq(jobs.actionId, later.action));
    expect(open?.status).toBe("claimed");
  });

  it("operator: confirmed_executed only for a delegated UNKNOWN action, by a user of its org, with a note", async () => {
    const unknown = async (k: K) => {
      const h = await ready(k);
      await issue(k, h, k === "A" ? "A1" : "B1", { expiresAt: inSeconds(2) });
      return h;
    };
    const a = await unknown("A");
    const b = await unknown("B");
    const decide = (k: K, h: { action: string }, over: Record<string, unknown> = {}) =>
      withOrg(app, ten[k].org, (tx) =>
        tx.insert(actionEvents).values({
          orgId: ten[k].org,
          actionId: h.action,
          axis: "execution",
          fromStatus: "UNKNOWN",
          toStatus: "SUCCEEDED",
          actorKind: "user",
          actorId: ten[k].user,
          source: "operator",
          reason: "confirmed_executed",
          data: { note: "seen in the customer's own system" },
          occurredAt: new Date(),
          ...over,
        }),
      );
    // Still DISPATCHING: there is nothing to decide yet.
    await expectDbError(decide("A", a, { fromStatus: "DISPATCHING" }), /is not allowed/);
    await wait(3_100);
    expect(await call("A", "expire_execution_token", a.action)).toBe("expired");
    expect(await call("B", "expire_execution_token", b.action)).toBe("expired");
    for (const over of [
      { actorId: ten.B.user }, // a user of another org
      { actorKind: "system", actorId: null },
      { actorKind: "agent", actorId: ten.A.agent },
      { data: {} },
      { data: { note: " \n\t " } },
      { data: { note: 7 } },
      { reason: "confirmed_not_written" },
      { reason: null },
      { source: "report" },
      { source: "token_expiry", reason: "token_expired" },
    ])
      await expectDbError(decide("A", a, over), /execution UNKNOWN → SUCCEEDED is not allowed/);
    expect((await written(a)).execution).toBe("UNKNOWN");
    // A managed action leaves UNKNOWN as before (ADR-001c): never by confirmed_executed.
    const managed = await withOrg(app, ten.A.org, async (tx) => {
      const m = await action(tx, ten.A, await workflow(tx, ten.A, "managed-4"), "managed-4");
      await authorize(tx, ten.A, m);
      await queue(tx, ten.A, m);
      await move(tx, ten.A.org, m.id, "execution", "QUEUED", "DISPATCHING");
      await move(tx, ten.A.org, m.id, "execution", "DISPATCHING", "UNKNOWN");
      return m;
    });
    await expectDbError(
      decide("A", { action: managed.id }),
      /execution UNKNOWN → SUCCEEDED is not allowed/,
    );
    for (const [k, h] of [
      ["A", a],
      ["B", b],
    ] as const) {
      await decide(k, h);
      const [row] = await pgx.admin.select().from(actions).where(eq(actions.id, h.action));
      expect(row).toMatchObject({ executionStatus: "SUCCEEDED", evidenceLevel: "self_reported" });
      expect(row?.closedAt).not.toBeNull();
      expect((await written(h)).hold).toBe("PENDING"); // settled by cost, not by the decision (S6)
      await expectDbError(decide(k, h), /UNKNOWN/); // once
    }
  });
});
