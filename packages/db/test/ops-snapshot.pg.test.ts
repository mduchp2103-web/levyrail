// REAL POSTGRES: migration 0046 (LEV-009, issue #274; docs/lev-005/deploy-spec.md §6). The alert
// probe's role, levyrail_ops, reads one row of counts over every tenant through ops_snapshot() and
// nothing else. Tenants A and B carry what is counted; C and D carry the budget controls. Every
// tenant has its own site, workflows and budget. States are reached through the real write paths
// (events, claim_jobs, the reserve step); only the database's own timestamps are moved back, by
// the owner with triggers off, where the function measures an age.
import { readFile } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  budgets,
  costEvents,
  costReservations,
  jobs,
  modelOperations,
  verificationResults,
  withOrg,
  workerHeartbeat,
} from "../src/index.js";
import { T0, type Tenant, action, authorize, move, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const MINUTE = 60_000;
const COLUMNS = [
  "jobs_overdue_dispatch",
  "jobs_overdue_reconcile",
  "jobs_overdue_verify",
  "jobs_oldest_overdue_s",
  "jobs_lease_expired",
  "executions_unknown_1h",
  "verifications_unknown_1h",
  "budgets_over_80pct",
  "budgets_blocked",
  "reservations_expired_unreleased",
  "worker_heartbeat_age_s",
  "snapshot_at",
] as const;
type K = "A" | "B" | "C" | "D";
type Snapshot = Record<Exclude<(typeof COLUMNS)[number], "snapshot_at">, number | null> & {
  /** timestamptz as node-postgres hands it to Drizzle's raw execute: text. */
  snapshot_at: string;
};
const time = (at: string): number => new Date(at).getTime();

describePg("ops_snapshot() and the levyrail_ops role (0046, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const snapshots = (db: Db = pgx.admin) =>
    queryRows<Snapshot>(db, sql`select * from ops_snapshot()`);
  const snapshot = async (): Promise<Snapshot> => {
    const rows = await snapshots();
    expect(rows).toHaveLength(1);
    return rows[0] as Snapshot;
  };
  /** Runs `fn` on the owner's connection under another role, for one transaction. */
  const as = <T>(role: string, fn: (tx: Db) => Promise<T>): Promise<T> =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local role ${role}`));
      return fn(tx);
    });
  /** SQLSTATE of a failed query (Drizzle wraps the driver's error), or "succeeded". */
  const sqlstate = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (err) {
      for (let e: unknown = err; e instanceof Error; e = e.cause) {
        const code = (e as { code?: unknown }).code;
        if (typeof code === "string") return code;
      }
      return "no sqlstate";
    }
    return "succeeded";
  };

  /** A new cms_post action of tenant k on its own workflow, nothing decided yet. */
  const plain = (k: K) => {
    const key = `o${String(++n)}`;
    return withOrg(app, ten[k].org, async (tx) =>
      action(tx, ten[k], await workflow(tx, ten[k], key), key),
    );
  };
  const exec = (k: K, id: string, from: string, to: string, over: object = {}) =>
    withOrg(app, ten[k].org, (tx) =>
      tx.insert(actionEvents).values({
        orgId: ten[k].org,
        actionId: id,
        axis: "execution",
        fromStatus: from,
        toStatus: to,
        actorKind: "system",
        source: "dispatch",
        occurredAt: T0,
        ...over,
      }),
    );
  /** QUEUED with its dispatch job, which could first run `lateMs` ago (one transaction). */
  const queued = async (k: K, lateMs: number) => {
    const a = await plain(k);
    await withOrg(app, ten[k].org, async (tx) => {
      await authorize(tx, ten[k], a);
      await tx.insert(jobs).values({
        orgId: ten[k].org,
        kind: "dispatch",
        actionId: a.id,
        runAfter: new Date(Date.now() - lateMs),
      });
      await move(tx, ten[k].org, a.id, "execution", "NOT_STARTED", "QUEUED");
    });
    return a;
  };
  /** An action brought to execution UNKNOWN or SUCCEEDED; its dispatch job is not yet due. */
  const executed = async (k: K, status: "UNKNOWN" | "SUCCEEDED") => {
    const a = await queued(k, -60 * MINUTE);
    await exec(k, a.id, "QUEUED", "DISPATCHING");
    await exec(k, a.id, "DISPATCHING", status);
    return a;
  };
  /** A verifier run whose two checks could not be read: verification UNKNOWN. */
  const verificationUnknown = async (k: K) => {
    const a = await executed(k, "SUCCEEDED");
    await withOrg(pgx.admin, ten[k].org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: ten[k].org, kind: "verify", actionId: a.id, runAfter: T0 })
        .returning({ id: jobs.id });
      const rows = await tx
        .insert(verificationResults)
        .values(
          ["rest_readback", "public_url"].map((check) => ({
            orgId: ten[k].org,
            actionId: a.id,
            jobId: job?.id ?? "",
            check,
            result: "unknown",
            evidence: { test: true },
            checkedAt: T0,
          })),
        )
        .returning({ id: verificationResults.id });
      await tx.insert(actionEvents).values({
        orgId: ten[k].org,
        actionId: a.id,
        axis: "verification",
        fromStatus: "NOT_CHECKED",
        toStatus: "UNKNOWN",
        actorKind: "system",
        source: "verifier",
        data: { results: rows.map((r) => r.id) },
        occurredAt: T0,
      });
    });
    return a;
  };
  /** A later verifier run on the same action: two results of `result`, and the event from → to. */
  const reverify = async (
    k: K,
    actionId: string,
    result: "pass" | "unknown",
    from: string,
    to: string,
  ): Promise<string> => {
    // One open job per action and kind: the earlier run's job is finished first (owner, triggers off).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update jobs set status = 'done' where action_id = ${actionId} and kind = 'verify'`,
      );
    });
    return withOrg(pgx.admin, ten[k].org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: ten[k].org, kind: "verify", actionId, runAfter: T0 })
        .returning({ id: jobs.id });
      const rows = await tx
        .insert(verificationResults)
        .values(
          ["rest_readback", "public_url"].map((check) => ({
            orgId: ten[k].org,
            actionId,
            jobId: job?.id ?? "",
            check,
            result,
            addressClass: check === "public_url" && result === "pass" ? "public" : null,
            evidence: { test: true },
            checkedAt: T0,
          })),
        )
        .returning({ id: verificationResults.id });
      const [event] = await tx
        .insert(actionEvents)
        .values({
          orgId: ten[k].org,
          actionId,
          axis: "verification",
          fromStatus: from,
          toStatus: to,
          actorKind: "system",
          source: "verifier",
          data: { results: rows.map((r) => r.id) },
          occurredAt: T0,
        })
        .returning({ id: actionEvents.id });
      return event?.id ?? "";
    });
  };
  /** Moves one event's recorded_at back (owner, triggers off). */
  const recordedAgo = (eventId: string, minutes: number) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update action_events set recorded_at = now() - make_interval(mins => ${minutes}::int)
            where id = ${eventId}`,
      );
    });
  /** Moves the database's own time of the action's entry into UNKNOWN back (owner, triggers off). */
  const unknownSince = (actionId: string, axis: "execution" | "verification", minutes: number) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      const rows = await queryRows<{ id: string }>(
        tx,
        sql`update action_events set recorded_at = now() - make_interval(mins => ${minutes}::int)
            where action_id = ${actionId} and axis = ${axis} and to_status = 'UNKNOWN' returning id`,
      );
      expect(rows).toHaveLength(1);
    });
  /** A queued job of `kind` on a fresh action of tenant k, first runnable `lateMs` ago. */
  const job = async (k: K, kind: "reconcile" | "verify", lateMs: number): Promise<string> => {
    const a = await plain(k);
    const [j] = await withOrg(app, ten[k].org, (tx) =>
      tx
        .insert(jobs)
        .values({
          orgId: ten[k].org,
          kind,
          actionId: a.id,
          runAfter: new Date(Date.now() - lateMs),
        })
        .returning({ id: jobs.id }),
    );
    return j?.id ?? "";
  };
  /** claim_jobs as the worker calls it; returns the ids it handed out. */
  const claim = async (kind: string, nowAgoMin: number, leaseSeconds: number) =>
    (
      await queryRows<{ job_id: string }>(
        app,
        sql`select job_id from claim_jobs(1, now() - make_interval(mins => ${nowAgoMin}::int),
                                          ${leaseSeconds}::int, array[${kind}]::text[])`,
      )
    ).map((r) => r.job_id);
  /** Operation + reservation of `micros` through the reserve step; returns the operation id. */
  const reserve = async (k: K, micros: bigint, ttlMs = 60 * MINUTE): Promise<string> => {
    const key = `m${String(++n)}`;
    return withOrg(app, ten[k].org, async (tx) => {
      const w = await workflow(tx, ten[k], key);
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          workflowId: w.id,
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: micros,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: micros,
        expiresAt: new Date(Date.now() + ttlMs),
      });
      return op?.id ?? "";
    });
  };
  const costEvent = (k: K, op: string, to: string, over: object = {}) =>
    pgx.admin.insert(costEvents).values({
      orgId: ten[k].org,
      operationId: op,
      fromStatus: "RESERVED",
      toStatus: to,
      occurredAt: new Date(),
      ...over,
    });

  it("an empty database: one row, exactly these integer columns in this order, every count 0, both ages null", async () => {
    const res = await pgx.adminPool.query("select * from ops_snapshot()");
    expect(res.fields.map((f) => f.name)).toEqual([...COLUMNS]);
    const types = await pgx.adminPool.query<{ oid: number; name: string }>(
      "select oid::int as oid, oid::regtype::text as name from pg_type where oid = any($1::oid[])",
      [res.fields.map((f) => f.dataTypeID)],
    );
    const typeName = new Map(types.rows.map((t) => [t.oid, t.name]));
    // No text, uuid or json column exists that could carry something a tenant wrote.
    expect(res.fields.map((f) => typeName.get(f.dataTypeID))).toEqual([
      ...COLUMNS.slice(0, -1).map(() => "integer"),
      "timestamp with time zone",
    ]);

    const before = Date.now();
    const s = await snapshot();
    const { snapshot_at: at, ...counts } = s;
    expect(counts).toEqual({
      jobs_overdue_dispatch: 0,
      jobs_overdue_reconcile: 0,
      jobs_overdue_verify: 0,
      jobs_oldest_overdue_s: null,
      jobs_lease_expired: 0,
      executions_unknown_1h: 0,
      verifications_unknown_1h: 0,
      budgets_over_80pct: 0,
      budgets_blocked: 0,
      reservations_expired_unreleased: 0,
      worker_heartbeat_age_s: null,
    });
    expect(Math.abs(time(at) - before)).toBeLessThan(MINUTE);
  });

  it("counts are sums over tenants; late-by-a-minute, live leases, recent or resolved UNKNOWN, 79 %, released and expired holds are left out", async () => {
    for (const k of ["A", "B", "C", "D"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 16, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: k === "A" ? 1_000_000n : 10_000_000n })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "" };
    }
    expect(new Set(Object.values(ten).map((t) => t.site)).size).toBe(4);

    // Leases, through claim_jobs: A's claim lapsed 29 minutes ago, B's runs for ten more minutes.
    const lapsed = await job("A", "reconcile", 60 * MINUTE);
    const live = await job("B", "verify", 60 * MINUTE);
    expect(await claim("reconcile", 30, 60)).toEqual([lapsed]);
    expect(await claim("verify", 0, 600)).toEqual([live]);

    // Overdue queued jobs: dispatch in A (the oldest, 10 minutes) and in B, reconcile in A,
    // verify in B. One minute late, and not yet due, are not overdue.
    await queued("A", 10 * MINUTE);
    await queued("B", 4 * MINUTE);
    await job("A", "reconcile", 3 * MINUTE);
    await job("B", "verify", 5 * MINUTE);
    await job("A", "verify", MINUTE);
    await job("B", "reconcile", -60 * MINUTE);
    await queued("B", MINUTE);

    // Execution UNKNOWN: over an hour in A and in B; 10 and 59 minutes are too recent; one that
    // was UNKNOWN two hours ago and has since been reconciled is no longer UNKNOWN.
    await unknownSince((await executed("A", "UNKNOWN")).id, "execution", 120);
    await unknownSince((await executed("B", "UNKNOWN")).id, "execution", 61);
    await unknownSince((await executed("A", "UNKNOWN")).id, "execution", 10);
    await unknownSince((await executed("B", "UNKNOWN")).id, "execution", 59);
    const resolved = await executed("B", "UNKNOWN");
    await unknownSince(resolved.id, "execution", 120);
    await exec("B", resolved.id, "UNKNOWN", "SUCCEEDED", { source: "reconcile" });

    // Verification UNKNOWN: over an hour in A and in B, ten minutes in A.
    await unknownSince((await verificationUnknown("A")).id, "verification", 90);
    await unknownSince((await verificationUnknown("B")).id, "verification", 61);
    await unknownSince((await verificationUnknown("A")).id, "verification", 10);
    // Re-entry: UNKNOWN two hours ago, then VERIFIED, then UNKNOWN again ten minutes ago: the clock
    // is that of the latest entry, so it is not counted yet.
    const again = await verificationUnknown("A");
    await unknownSince(again.id, "verification", 120);
    await recordedAgo(await reverify("A", again.id, "pass", "UNKNOWN", "VERIFIED"), 30);
    await recordedAgo(await reverify("A", again.id, "unknown", "VERIFIED", "UNKNOWN"), 10);
    // A second unreadable run on an action already UNKNOWN does not restart its hour: counted.
    const stuck = await verificationUnknown("B");
    await unknownSince(stuck.id, "verification", 120);
    await reverify("B", stuck.id, "unknown", "UNKNOWN", "UNKNOWN");

    // Budgets. A: one live hold of exactly 80 %. B: PENDING 50 % + RESERVED 30 %. C: one micro
    // under 80 %, plus a released hold that counts for nothing; then blocked. D: 50 % live and
    // 40 % that expires in a few seconds.
    await reserve("A", 800_000n);
    await costEvent("B", await reserve("B", 5_000_000n), "PENDING");
    await reserve("B", 3_000_000n);
    await reserve("C", 7_999_999n);
    await costEvent("C", await reserve("C", 2_000_000n), "RELEASED", { reason: "cancelled" });
    await pgx.admin.execute(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${ten.C.budget}`,
    );
    await reserve("D", 5_000_000n);

    // Heartbeats: with only an hour-old one the age is an hour; a fresh one makes it seconds.
    await workerHeartbeat(app, "worker-1", "dev");
    await pgx.admin.execute(
      sql`update worker_heartbeats set seen_at = now() - interval '1 hour' where worker_id = 'worker-1'`,
    );
    const stale = (await snapshot()).worker_heartbeat_age_s ?? -1;
    expect(stale).toBeGreaterThanOrEqual(3600);
    expect(stale).toBeLessThan(3660);
    await workerHeartbeat(app, "worker-2", "dev");

    // D's short hold is live: D stands at 90 % and nothing has expired.
    const short = await reserve("D", 4_000_000n, 3_000);
    const held = await snapshot();
    expect(held.budgets_over_80pct).toBe(3);
    expect(held.reservations_expired_unreleased).toBe(0);
    for (;;) {
      const [r] = await queryRows<{ expired: boolean }>(
        pgx.admin,
        sql`select expires_at < now() as expired from cost_reservations where operation_id = ${short}`,
      );
      if (r?.expired === true) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    const s = await snapshot();
    const { snapshot_at: at, jobs_oldest_overdue_s: oldest, worker_heartbeat_age_s: age, ...c } = s;
    expect(c).toEqual({
      jobs_overdue_dispatch: 2, // A + B
      jobs_overdue_reconcile: 1, // A
      jobs_overdue_verify: 1, // B
      jobs_lease_expired: 1, // A; B's lease is live
      executions_unknown_1h: 2, // A + B
      verifications_unknown_1h: 3, // A + B + B's stuck one
      budgets_over_80pct: 2, // A + B; C is under, D's expired hold no longer counts
      budgets_blocked: 1, // C
      reservations_expired_unreleased: 1, // D
    });
    // The oldest overdue job is A's ten-minute dispatch, not the hour-old claimed ones.
    expect(oldest).toBeGreaterThanOrEqual(600);
    expect(oldest).toBeLessThan(720);
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(60);
    expect(Math.abs(time(at) - Date.now())).toBeLessThan(MINUTE);
  });

  it("privileges: the runtime roles are refused (42501); levyrail_ops has this one function and no table", async () => {
    for (const role of ["levyrail_app", "levyrail_auth"])
      expect(await sqlstate(as(role, (tx) => snapshots(tx)))).toBe("42501");
    // The same from the application's own connection, inside a tenant session.
    expect(await sqlstate(withOrg(app, ten.A.org, (tx) => snapshots(tx)))).toBe("42501");
    expect(await as("levyrail_ops", (tx) => snapshots(tx))).toHaveLength(1);

    const tables = await queryRows<{ name: string; kind: string; any: boolean }>(
      pgx.admin,
      sql`select c.relname as name, c.relkind::text as kind,
                 has_table_privilege('levyrail_ops', c.oid, 'SELECT, INSERT, UPDATE, DELETE') as any
          from pg_class c
          where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v')`,
    );
    expect(tables.length).toBeGreaterThan(30);
    expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(["actions", "jobs"]));
    expect(tables.filter((t) => t.any).map((t) => t.name)).toEqual([]);
    expect(
      await sqlstate(as("levyrail_ops", (tx) => tx.execute(sql`select count(*) from jobs`))),
    ).toBe("42501");

    // The role executes ops_snapshot() and nothing else: no other definer function (one left open to
    // PUBLIC included), and nothing that PUBLIC may not execute.
    const own = await queryRows<{ name: string }>(
      pgx.admin,
      sql`select p.proname::text as name from pg_proc p
          where p.pronamespace = 'public'::regnamespace
            and has_function_privilege('levyrail_ops', p.oid, 'EXECUTE')
            and ((p.prosecdef and p.prorettype <> 'trigger'::regtype)
                 or not has_function_privilege('public', p.oid, 'EXECUTE'))
          order by 1`,
    );
    expect(own.map((r) => r.name)).toEqual(["ops_snapshot", "record_anchor_timestamp_manual"]);
    const [role] = await queryRows<{ login: boolean; super: boolean; bypass: boolean; in: number }>(
      pgx.admin,
      sql`select r.rolcanlogin as login, r.rolsuper as super, r.rolbypassrls as bypass,
                 (select count(*)::int from pg_auth_members m where m.member = r.oid) as in
          from pg_roles r where r.rolname = 'levyrail_ops'`,
    );
    expect(role).toEqual({ login: false, super: false, bypass: false, in: 0 });

    const [fn] = await queryRows<{ definer: boolean; config: string[] }>(
      pgx.admin,
      sql`select prosecdef as definer, proconfig as config from pg_proc
          where oid = 'public.ops_snapshot()'::regprocedure`,
    );
    expect(fn?.definer).toBe(true);
    const path = fn?.config.find((c) => c.startsWith("search_path="));
    expect(path?.split(",").at(-1)?.trim()).toBe("pg_temp");
    expect(path).not.toMatch(/\$user/);
  });

  it("the migration refuses a levyrail_ops that is not the plain group (0P000): an attribute, a membership", async () => {
    const file = await readFile(
      new URL("../drizzle/0046_ops_snapshot.sql", import.meta.url),
      "utf8",
    );
    const guard = file.split("--> statement-breakpoint").find((s) => s.includes("must not have"));
    if (guard === undefined) throw new Error("the role guard of 0046 is missing");
    const rolledBack = new Error("rolled back");
    // Each change to the role lives in a transaction of the owner that is rolled back.
    const guardAfter = async (change: string | undefined): Promise<string> => {
      let code = "not run";
      await pgx.admin
        .transaction(async (tx) => {
          if (change !== undefined) await tx.execute(sql.raw(change));
          await tx.execute(sql`savepoint g`);
          code = await sqlstate(tx.execute(sql.raw(guard)));
          await tx.execute(sql`rollback to savepoint g`);
          throw rolledBack;
        })
        .catch((e: unknown) => {
          if (e !== rolledBack) throw e;
        });
      return code;
    };
    expect(await guardAfter(undefined)).toBe("succeeded");
    expect(await guardAfter("alter role levyrail_ops login")).toBe("0P000");
    expect(await guardAfter("alter role levyrail_ops createdb")).toBe("0P000");
    expect(await guardAfter("alter role levyrail_ops createrole")).toBe("0P000");
    expect(await guardAfter("grant levyrail_app to levyrail_ops")).toBe("0P000");
    expect(await guardAfter("grant levyrail_auth to levyrail_ops")).toBe("0P000");
  });

  it("as levyrail_ops: one row for both tenants, the same counts the owner sees, in a read-only transaction", async () => {
    const [vol] = await queryRows<{ v: string }>(
      pgx.admin,
      sql`select provolatile::text as v from pg_proc where oid = 'public.ops_snapshot()'::regprocedure`,
    );
    expect(vol?.v).toBe("s");

    const { snapshot_at: ownerAt, jobs_oldest_overdue_s: o1, ...owner } = await snapshot();
    const rows = await pgx.admin.transaction(
      async (tx) => {
        await tx.execute(sql`set local role levyrail_ops`);
        return snapshots(tx);
      },
      { accessMode: "read only" },
    );
    expect(rows).toHaveLength(1);
    const { snapshot_at: at, jobs_oldest_overdue_s: o2, ...seen } = rows[0] as Snapshot;
    const { worker_heartbeat_age_s: a1, ...ownerCounts } = owner;
    const { worker_heartbeat_age_s: a2, ...seenCounts } = seen;
    expect(seenCounts).toEqual(ownerCounts);
    // Both tenants are in the one row: each of these needs A's and B's rows.
    expect(seenCounts.jobs_overdue_dispatch).toBe(2);
    expect(seenCounts.executions_unknown_1h).toBe(2);
    expect(seenCounts.verifications_unknown_1h).toBe(3);
    expect(seenCounts.budgets_over_80pct).toBe(2);
    expect(o2).toBeGreaterThanOrEqual(o1 ?? Infinity);
    expect(a2).toBeGreaterThanOrEqual(a1 ?? Infinity);
    expect(time(at)).toBeGreaterThanOrEqual(time(ownerAt));
  });
});
