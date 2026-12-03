// REAL POSTGRES: migration 0051 (LEV-012 S4b, docs/lev-012/spec.md §6.1 and §6.2 items 6–9;
// ADR-004b §2, ADR-007 §2.2) under role levyrail_app. Three tenants without a parent, each with
// its own site, agent and USD budget: A and B (paths and isolation), C (a blocked budget).
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  HoldError,
  actionEvents,
  actions,
  approvals,
  budgets,
  costEvents,
  costReservations,
  insertPolicyVersion,
  modelOperations,
  releaseHold,
  startCall,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, failure, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
type K = "A" | "B" | "C";

describePg("start_call, release_hold and the hold of a closed action (0051, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B", "C"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "" };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  interface Held {
    action: string;
    snapshotHash: string;
    op: string;
  }
  /** A delegated action with its hold, as the app, in one transaction. */
  const hold = (
    k: K,
    cap: bigint,
    expiresInMs = HOUR,
    over: Record<string, unknown> = {},
    after?: (tx: Db, h: Held) => Promise<unknown>,
  ): Promise<Held> =>
    withOrg(app, ten[k].org, async (tx) => {
      const key = `a${String(++n)}`;
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: ten[k].org,
          type: "http.request",
          agentId: ten[k].agent,
          idempotencyKey: key,
          fingerprint: hex(key),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${key}`),
          expiresAt: new Date(T0.getTime() + HOUR),
          ...over,
        })
        .returning();
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          kind: "action",
          actionId: a?.id ?? "",
          currency: "USD",
          costCapMicros: cap,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: cap,
        expiresAt: new Date(Date.now() + expiresInMs),
      });
      const h = { action: a?.id ?? "", snapshotHash: a?.snapshotHash ?? "", op: op?.id ?? "" };
      await after?.(tx, h);
      return h;
    });
  const reservationOf = async (op: string) =>
    (
      await queryRows<{ status: string; released: boolean }>(
        pgx.admin,
        sql`select status, released_at is not null as released from cost_reservations
            where operation_id = ${op}`,
      )
    )[0];
  const eventsOf = (op: string) =>
    pgx.admin.select().from(costEvents).where(eq(costEvents.operationId, op));
  const heldOn = async (k: K) =>
    BigInt(
      (
        await queryRows<{ held: string }>(
          pgx.admin,
          sql`select coalesce(sum(amount_micros), 0)::text as held from cost_reservations
              where budget_id = ${ten[k].budget} and status in ('RESERVED', 'PENDING')`,
        )
      )[0]?.held ?? "-1",
    );
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e instanceof HoldError ? e.code : `other: ${String(e)}`;
    }
    return "succeeded";
  };
  const start = (k: K, op: string) => withOrg(app, ten[k].org, (tx) => startCall(tx, op));
  const release = (k: K, op: string, reason = "test") =>
    withOrg(app, ten[k].org, (tx) => releaseHold(tx, op, reason));

  /** The ways a PENDING action ends without a token, each as the rows its transaction writes. */
  const endings: Record<string, (tx: Db, k: K, h: Held) => Promise<unknown>> = {
    CANCELLED: (tx, k, h) => tx.insert(actionEvents).values(ending(k, h, "CANCELLED", "api")),
    EXPIRED: (tx, k, h) => tx.insert(actionEvents).values(ending(k, h, "EXPIRED", "expiry")),
    REJECTED: async (tx, k, h) => {
      await tx.insert(approvals).values({
        orgId: ten[k].org,
        actionId: h.action,
        decision: "reject",
        approverUserId: ten[k].user,
        snapshotHash: h.snapshotHash,
        decidedAt: T0,
      });
      await tx.insert(actionEvents).values({
        ...ending(k, h, "REJECTED", "api"),
        actorKind: "user",
        actorId: ten[k].user,
      });
    },
  };
  const ending = (k: K, h: Held, to: string, source: string) => ({
    orgId: ten[k].org,
    actionId: h.action,
    axis: "authorization",
    fromStatus: "PENDING",
    toStatus: to,
    actorKind: "system",
    source,
    occurredAt: T0,
  });

  for (const [to, end] of Object.entries(endings))
    it(`a delegated action that ends ${to} must release its hold in the same transaction`, async () => {
      for (const k of ["A", "B"] as const) {
        const h = await hold(k, 1_500n);
        const before = await heldOn(k);
        // Without the release: refused at commit, nothing changes.
        await expectDbError(
          withOrg(app, ten[k].org, (tx) => end(tx, k, h)),
          /its hold is still RESERVED/,
        );
        expect(await reservationOf(h.op)).toEqual({ status: "RESERVED", released: false });
        // With it: commits, and the held amount drops by exactly the estimate.
        await withOrg(app, ten[k].org, async (tx) => {
          await end(tx, k, h);
          expect(await releaseHold(tx, h.op, `action ${to.toLowerCase()}`)).toBe(true);
        });
        expect(await reservationOf(h.op)).toEqual({ status: "RELEASED", released: true });
        expect(await heldOn(k)).toBe(before - 1_500n);
        const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, h.action));
        expect(a?.authorizationStatus).toBe(to);
      }
    });

  it("a hold that already left RESERVED is untouched when its action ends", async () => {
    const h = await hold("A", 700n);
    await start("A", h.op);
    await withOrg(app, ten.A.org, (tx) => endings.CANCELLED?.(tx, "A", h) ?? Promise.resolve());
    expect(await reservationOf(h.op)).toEqual({ status: "PENDING", released: false });
    // An action that stays open keeps its hold: nothing to release.
    const open = await hold("A", 700n);
    await withOrg(app, ten.A.org, (tx) =>
      tx.execute(sql`select 1 from actions where id = ${open.action}`),
    );
    expect(await reservationOf(open.op)).toEqual({ status: "RESERVED", released: false });
  });

  it("start_call moves a live hold once, with one system event", async () => {
    const h = await hold("A", 1_000n);
    await start("A", h.op);
    expect(await reservationOf(h.op)).toEqual({ status: "PENDING", released: false });
    expect(await codeOf(start("A", h.op))).toBe("hold_not_reserved");
    const events = await eventsOf(h.op);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      orgId: ten.A.org,
      seq: 1,
      fromStatus: "RESERVED",
      toStatus: "PENDING",
      actorKind: "system",
      actorUserId: null,
    });
    // The operation mirrors it.
    const [op] = await pgx.admin.select().from(modelOperations).where(eq(modelOperations.id, h.op));
    expect(op?.costStatus).toBe("PENDING");
  });

  it("start_call refuses an expired hold, even when the transaction began before expiry", async () => {
    const h = await hold("A", 1_000n, 1_000);
    const late = withOrg(app, ten.A.org, async (tx) => {
      await tx.execute(sql`select count(*) from cost_reservations`); // the snapshot, before expiry
      await new Promise((r) => setTimeout(r, 1_300)); // the database clock, not a fake one
      await startCall(tx, h.op);
    });
    expect(await codeOf(late)).toBe("hold_expired");
    expect(await reservationOf(h.op)).toEqual({ status: "RESERVED", released: false });
    expect(await eventsOf(h.op)).toHaveLength(0);
    // An expired hold can still be released.
    expect(await release("A", h.op, "expired")).toBe(true);
  });

  it("start_call refuses a blocked budget; the other tenants are unaffected", async () => {
    const h = await hold("C", 1_000n);
    const other = await hold("B", 1_000n);
    await pgx.admin.execute(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${ten.C.budget}`,
    );
    expect(await codeOf(start("C", h.op))).toBe("budget_blocked");
    expect(await reservationOf(h.op)).toEqual({ status: "RESERVED", released: false });
    await start("B", other.op);
    // A blocked budget still lets a hold go.
    expect(await release("C", h.op)).toBe(true);
  });

  it("no org in the session is refused; another tenant's operation looks like an unknown one", async () => {
    const b = await hold("B", 1_000n);
    for (const q of [
      sql`select start_call(${b.op}::uuid)`,
      sql`select release_hold(${b.op}::uuid, 'x')`,
    ])
      await expectDbError(app.execute(q), /operation_not_found: no org in the session/);
    const unknown = crypto.randomUUID();
    for (const call of [
      (op: string) =>
        withOrg(app, ten.A.org, (tx) => tx.execute(sql`select start_call(${op}::uuid)`)),
      (op: string) =>
        withOrg(app, ten.A.org, (tx) => tx.execute(sql`select release_hold(${op}::uuid, 'x')`)),
    ]) {
      const foreign = await failure(call(b.op));
      expect(foreign).toMatch(/operation_not_found: no such operation/);
      expect(foreign.replaceAll(b.op, "<id>")).toBe(
        (await failure(call(unknown))).replaceAll(unknown, "<id>"),
      );
    }
    expect(await codeOf(start("A", b.op))).toBe("operation_not_found");
    expect(await codeOf(release("A", b.op))).toBe("operation_not_found");
    expect(await reservationOf(b.op)).toEqual({ status: "RESERVED", released: false });
    expect(await eventsOf(b.op)).toHaveLength(0);
    // Its owner moves it.
    await start("B", b.op);
  });

  it("release_hold: four concurrent calls → one event, released once", async () => {
    const h = await hold("A", 2_000n);
    const before = await heldOn("A");
    const results = await Promise.all([1, 2, 3, 4].map(() => release("A", h.op, "cancelled")));
    expect(results.filter((r) => r)).toHaveLength(1);
    expect(results.filter((r) => !r)).toHaveLength(3);
    const events = await eventsOf(h.op);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      fromStatus: "RESERVED",
      toStatus: "RELEASED",
      reason: "cancelled",
    });
    expect(await reservationOf(h.op)).toEqual({ status: "RELEASED", released: true });
    expect(await heldOn("A")).toBe(before - 2_000n);
    expect(await release("A", h.op)).toBe(false); // later too, and nothing is written
    expect(await eventsOf(h.op)).toHaveLength(1);
  });

  it("release_hold needs a reason and refuses a PENDING hold: an unknown outcome keeps its hold", async () => {
    const h = await hold("B", 1_000n);
    for (const reason of ["", "   ", "\n\t"])
      await expectDbError(release("B", h.op, reason), /a reason is required/);
    await expectDbError(
      withOrg(app, ten.B.org, (tx) => tx.execute(sql`select release_hold(${h.op}::uuid, null)`)),
      /a reason is required/,
    );
    expect(await reservationOf(h.op)).toEqual({ status: "RESERVED", released: false });
    await start("B", h.op);
    expect(await codeOf(release("B", h.op))).toBe("hold_not_reserved");
    expect(await reservationOf(h.op)).toEqual({ status: "PENDING", released: false });
    expect(await eventsOf(h.op)).toHaveLength(1);
  });

  it("grants: no cost event by hand; both functions for the runtime role only; temporary objects change nothing", async () => {
    const h = await hold("A", 1_000n);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(costEvents).values({
          orgId: ten.A.org,
          operationId: h.op,
          fromStatus: "RESERVED",
          toStatus: "PENDING",
          occurredAt: new Date(),
        }),
      ),
      /permission denied/,
    );
    const grants = await queryRows<{ fn: string; role: string; ok: boolean }>(
      pgx.admin,
      sql`select f as fn, r as role, has_function_privilege(r, f, 'EXECUTE') as ok
          from unnest(array['start_call(uuid)', 'release_hold(uuid, text)']) f,
               unnest(array['public', 'levyrail_auth', 'levyrail_app']) r order by 1, 2`,
    );
    expect(grants.map((g) => `${g.fn} ${g.role} ${String(g.ok)}`)).toEqual([
      "release_hold(uuid, text) levyrail_app true",
      "release_hold(uuid, text) levyrail_auth false",
      "release_hold(uuid, text) public false",
      "start_call(uuid) levyrail_app true",
      "start_call(uuid) levyrail_auth false",
      "start_call(uuid) public false",
    ]);
    // Tables of the same names in pg_temp are not what the functions read or write.
    await withOrg(app, ten.A.org, async (tx) => {
      await tx.execute(
        sql`create temp table cost_reservations (like public.cost_reservations) on commit drop`,
      );
      await tx.execute(sql`create temp table cost_events (like public.cost_events) on commit drop`);
      await tx.execute(sql`create temp table budgets (like public.budgets) on commit drop`);
      expect(await releaseHold(tx, h.op, "temp")).toBe(true);
    });
    expect(await reservationOf(h.op)).toEqual({ status: "RELEASED", released: true });
    expect(await eventsOf(h.op)).toHaveLength(1);
  });

  // Last: once an org has a policy, every new action of it must carry the current version.
  it("a delegated action DENIED by policy at propose commits only with its hold released", async () => {
    for (const k of ["A", "B"] as const) {
      const version = (
        await withOrg(app, ten[k].org, (tx) =>
          insertPolicyVersion(tx, {
            orgId: ten[k].org,
            document: { schema: "levyrail.policy.v1", default: "DENY", rules: [] },
            documentHash: hex(`doc-${k}`),
            createdByUserId: ten[k].user,
          }),
        )
      ).version;
      const denied = { policyVersion: version, policyDecision: "DENY" };
      const deny = (tx: Db, h: Held) =>
        tx.insert(actionEvents).values(ending(k, h, "DENIED", "policy"));
      const before = await heldOn(k);
      const rows = () =>
        queryRows<{ c: string }>(
          pgx.admin,
          sql`select count(*) as c from actions where org_id = ${ten[k].org}`,
        );
      const actionsBefore = await rows();
      // Action, hold and DENIED in one transaction, the hold left RESERVED: nothing is written.
      await expectDbError(hold(k, 900n, HOUR, denied, deny), /its hold is still RESERVED/);
      expect(await rows()).toEqual(actionsBefore);
      const h = await hold(k, 900n, HOUR, denied, async (tx, held) => {
        await deny(tx, held);
        expect(await releaseHold(tx, held.op, "policy denied")).toBe(true);
      });
      expect(await reservationOf(h.op)).toEqual({ status: "RELEASED", released: true });
      expect(await heldOn(k)).toBe(before);
    }
  });
});
