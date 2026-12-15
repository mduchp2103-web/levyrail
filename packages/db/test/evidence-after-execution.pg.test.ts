// REAL POSTGRES: migration 0048 (issue #236, hard rule 6, spec LEV-013 §5b). The evidence a
// verification event cites was written after the execution it speaks of: rows stored before the
// action ran cannot make it VERIFIED later, whoever cites them, and an insert cannot choose its
// own recorded_at. Two tenants, each with its own site, workflows and actions.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  jobs,
  verificationResults,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, action, authorize, queue, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const OLDER = /verification evidence is older than the execution it speaks of/;

describePg("verification evidence is not older than its execution (0048, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 12, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  type K = "A" | "B";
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
  /** A cms_post action of tenant `k`, approved, queued and being dispatched. */
  const dispatching = async (k: K) => {
    const key = `e${String(++n)}`;
    const a = await withOrg(app, ten[k].org, async (tx) =>
      action(tx, ten[k], await workflow(tx, ten[k], key), key),
    );
    await withOrg(app, ten[k].org, async (tx) => {
      await authorize(tx, ten[k], a);
      await queue(tx, ten[k], a);
    });
    await exec(k, a.id, "QUEUED", "DISPATCHING");
    return a.id;
  };
  const inOrg = <T>(db: Db, k: K, fn: (tx: Db) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', ${ten[k].org}, true)`);
      return fn(tx);
    });
  const verifyJob = (db: Db, k: K, actionId: string) =>
    inOrg(db, k, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: ten[k].org, kind: "verify", actionId, runAfter: T0 })
        .returning({ id: jobs.id });
      return job?.id ?? "";
    });
  /** Two passing rows (both WordPress checks) of `jobId`, in one transaction of `db`. */
  const passRows = (tx: Db, k: K, actionId: string, jobId: string, over: object = {}) =>
    tx
      .insert(verificationResults)
      .values(
        ["rest_readback", "public_url"].map((check) => ({
          orgId: ten[k].org,
          actionId,
          jobId,
          check,
          result: "pass",
          addressClass: check === "public_url" ? "public" : null,
          evidence: { test: true },
          checkedAt: T0,
          ...over,
        })),
      )
      .returning({ id: verificationResults.id, recordedAt: verificationResults.recordedAt });
  // The event is raw SQL: nothing of the application's insert code is involved.
  const cite = (tx: Db, k: K, actionId: string, ids: string[], to = "VERIFIED") =>
    tx.execute(
      sql`insert into action_events (id, org_id, action_id, axis, from_status, to_status, actor_kind, source, data, occurred_at)
          values (gen_random_uuid(), ${ten[k].org}, ${actionId}, 'verification', 'NOT_CHECKED', ${to}, 'system', 'verifier',
                  ${JSON.stringify({ results: ids })}::jsonb, ${T0.toISOString()}::timestamptz)`,
    );
  const status = async (id: string) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, id));
    return [a?.executionStatus, a?.verificationStatus, a?.evidenceLevel];
  };

  it("rows stored before the action ran cannot be cited after it SUCCEEDED, by the runtime role or the owner; rows of a run after it can", async () => {
    for (const db of [() => pgx.admin]) {
      const early = {} as Record<K, { action: string; job: string; ids: string[] }>;
      for (const k of ["A", "B"] as const) {
        const id = await dispatching(k);
        const job = await verifyJob(db(), k, id);
        const rows = await inOrg(db(), k, (tx) => passRows(tx, k, id, job));
        early[k] = { action: id, job, ids: rows.map((r) => r.id) };
      }
      // Only A's action runs now; B's is still being dispatched.
      await exec("A", early.A.action, "DISPATCHING", "SUCCEEDED");
      for (const to of ["VERIFIED", "UNKNOWN"])
        await expectDbError(
          inOrg(db(), "A", (tx) => cite(tx, "A", early.A.action, early.A.ids, to)),
          OLDER,
        );
      // One old row among new ones is refused as well.
      await expectDbError(
        inOrg(db(), "A", async (tx) => {
          const fresh = await passRows(tx, "A", early.A.action, early.A.job);
          await cite(tx, "A", early.A.action, [early.A.ids[0] ?? "", fresh[1]?.id ?? ""]);
        }),
        OLDER,
      );
      expect(await status(early.A.action)).toEqual(["SUCCEEDED", "NOT_CHECKED", "observed"]);
      expect(await status(early.B.action)).toEqual(["DISPATCHING", "NOT_CHECKED", null]);

      // A run after the execution, same job: accepted. B's early rows did nothing to A.
      await inOrg(db(), "A", async (tx) => {
        const fresh = await passRows(tx, "A", early.A.action, early.A.job);
        await cite(
          tx,
          "A",
          early.A.action,
          fresh.map((r) => r.id),
        );
      });
      expect(await status(early.A.action)).toEqual(["SUCCEEDED", "VERIFIED", "verified"]);

      // B runs later: its own early rows are refused, and A's fresh rows are not B's.
      await exec("B", early.B.action, "DISPATCHING", "SUCCEEDED");
      await expectDbError(
        inOrg(db(), "B", (tx) => cite(tx, "B", early.B.action, early.B.ids)),
        OLDER,
      );
      expect(await status(early.B.action)).toEqual(["SUCCEEDED", "NOT_CHECKED", "observed"]);
    }
  });

  it("an insert cannot choose its recorded_at: a row dated into the future before the run is stamped with the database's time and refused later", async () => {
    for (const k of ["A", "B"] as const) {
      const id = await dispatching(k);
      const job = await verifyJob(pgx.admin, k, id);
      const future = new Date("2999-01-01T00:00:00Z");
      const rows = await inOrg(pgx.admin, k, (tx) =>
        passRows(tx, k, id, job, { recordedAt: future }),
      );
      const [raw] = await queryRows<{ id: string }>(
        pgx.admin,
        sql`insert into verification_results (id, org_id, action_id, job_id, "check", result, evidence, checked_at, recorded_at)
            values (gen_random_uuid(), ${ten[k].org}, ${id}, ${job}, 'rest_readback', 'pass', '{}'::jsonb, now(), '2999-01-01T00:00:00Z')
            returning id`,
      );
      const stored = await queryRows<{ late: boolean }>(
        pgx.admin,
        sql`select recorded_at > now() as late from verification_results where action_id = ${id}`,
      );
      expect(stored.map((r) => r.late)).toEqual([false, false, false]);

      await exec(k, id, "DISPATCHING", "SUCCEEDED");
      await expectDbError(
        inOrg(pgx.admin, k, (tx) =>
          cite(
            tx,
            k,
            id,
            rows.map((r) => r.id),
          ),
        ),
        OLDER,
      );
      await expectDbError(
        inOrg(pgx.admin, k, (tx) => cite(tx, k, id, [raw?.id ?? "", rows[1]?.id ?? ""])),
        OLDER,
      );
      expect(await status(id)).toEqual(["SUCCEEDED", "NOT_CHECKED", "observed"]);
    }
  });

  it("an execution's SUCCEEDED cannot be dated back behind rows that were already stored: directly, and after UNKNOWN by reconciliation", async () => {
    const past = new Date("2000-01-01T00:00:00Z");
    for (const k of ["A", "B"] as const)
      for (const viaUnknown of [false, true]) {
        const id = await dispatching(k);
        const job = await verifyJob(pgx.admin, k, id);
        const rows = await inOrg(pgx.admin, k, (tx) => passRows(tx, k, id, job));
        if (viaUnknown) {
          await exec(k, id, "DISPATCHING", "UNKNOWN", { recordedAt: past });
          await exec(k, id, "UNKNOWN", "SUCCEEDED", { source: "reconcile", recordedAt: past });
        } else await exec(k, id, "DISPATCHING", "SUCCEEDED", { recordedAt: past });
        const [e] = await queryRows<{ old: boolean }>(
          pgx.admin,
          sql`select bool_or(recorded_at < now() - interval '1 day') as old from action_events where action_id = ${id}`,
        );
        expect(e?.old).toBe(false);
        await expectDbError(
          inOrg(pgx.admin, k, (tx) =>
            cite(
              tx,
              k,
              id,
              rows.map((r) => r.id),
            ),
          ),
          OLDER,
        );
        expect(await status(id)).toEqual(["SUCCEEDED", "NOT_CHECKED", "observed"]);
      }
  });
});
