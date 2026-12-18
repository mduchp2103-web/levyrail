// REAL POSTGRES: migration 0145 (ADR-020 §2.2 items 1-2, §2.3; §5 tests 3 (scope part), 4-7 and
// 12; §6 item 1). An undo is checked against its original at insert:
// - the original, read FOR UPDATE, has execution SUCCEEDED and is not an undo itself;
// - the undo's agent, key, execution mode, target kind and site equal the original's (and its
//   sandbox flag, which the key implies, 0090);
// - an undo is never ALLOW;
// - at most one live undo per original (actions_one_live_undo), also under concurrency.
// The columns, the key namespace and the same-org check (0144) are in undo-columns.
// Two tenants, each with two sites, in every test.
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionAgents,
  actionEvents,
  actions,
  jobs,
  policies,
  verificationResults,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { T0, authorize, hex, queue } from "./action-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { type Action, HOUR, type UndoTenant, undoFixtures } from "./undo-fixtures.js";

describePg(
  "undo of an original: state, scope, policy and one live undo (0145, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let app: Db;
    const ten = {} as Record<string, UndoTenant>;
    const { key, undoTenant, read, event, cmsOriginal, cmsUndo, insertDelegated, delegated } =
      undoFixtures(() => pgx);

    beforeAll(async () => {
      pgx = await freshPostgres();
      app = pgx.app;
      for (const k of ["A", "B"]) ten[k] = await undoTenant(k);
    });
    afterAll(async () => {
      await pgx.close();
    });

    /** One verifier run as the worker records it: a verify job, its results and the event. */
    const verification = (
      t: UndoTenant,
      actionId: string,
      to: string,
      results: readonly (readonly [check: string, result: string])[],
    ) =>
      withOrg(pgx.admin, t.org, async (tx) => {
        const [j] = await tx
          .insert(jobs)
          .values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 })
          .returning({ id: jobs.id });
        const rows = await tx
          .insert(verificationResults)
          .values(
            results.map(([check, result]) => ({
              orgId: t.org,
              actionId,
              jobId: j?.id ?? "",
              check,
              result,
              evidence: { test: true },
              checkedAt: T0,
            })),
          )
          .returning({ id: verificationResults.id });
        await tx.insert(actionEvents).values({
          orgId: t.org,
          actionId,
          axis: "verification",
          fromStatus: "NOT_CHECKED",
          toStatus: to,
          actorKind: "system",
          source: "verifier",
          occurredAt: T0,
          data: { results: rows.map((r) => r.id) },
        });
      });

    const LIVE = /actions_one_live_undo/;
    const NOT_SUCCEEDED = /an undo needs an original whose execution SUCCEEDED/;
    const SCOPE = /an undo has the agent, key, sandbox flag, execution mode, target kind and site/;

    it("test 3 (scope part): an undo whose agent, key, execution mode, target kind or site differs is refused", async () => {
      for (const k of ["A", "B"]) {
        const t = ten[k] as UndoTenant;
        const o = await cmsOriginal(t, "SUCCEEDED");
        // Another agent of the same org.
        const [agent2] = await withOrg(app, t.org, (tx) =>
          tx
            .insert(actionAgents)
            .values({ orgId: t.org, name: key("agent") })
            .returning(),
        );
        await expectDbError(cmsUndo(t, o, { agentId: agent2?.id ?? "" }), SCOPE);
        // The other site of the same org.
        await expectDbError(cmsUndo(t, o, { siteId: t.site2 }), SCOPE);
        // A key the original was not proposed with.
        await expectDbError(cmsUndo(t, o, { apiKeyId: t.keys[0] }), SCOPE);
        // A generic undo of a cms_post original (it has no site either; the kind alone is below).
        await expectDbError(
          cmsUndo(t, o, {
            targetKind: "generic",
            workflowId: null,
            siteId: null,
            postId: null,
            draftVersion: null,
            sourceDraftDigest: null,
          }),
          SCOPE,
        );
        const d = await delegated(t, {}, "succeeded");
        // Another key of the same agent.
        await expectDbError(delegated(t, { undoesActionId: d.id, apiKeyId: t.keys[1] }), SCOPE);
        // Managed instead of delegated (generic, no site on either side).
        await expectDbError(
          delegated(t, { undoesActionId: d.id, executionMode: "managed" }),
          SCOPE,
        );
        // A cms_post undo of a generic original (the original has no site: only the kind differs).
        await expectDbError(
          delegated(t, {
            undoesActionId: d.id,
            targetKind: "cms_post",
            workflowId: o.workflowId,
            siteId: t.site,
            postId: "999",
            draftVersion: "2027-03-04T09:30:00",
            sourceDraftDigest: hex("draft"),
          }),
          SCOPE,
        );
        // The matching undo is accepted.
        expect((await delegated(t, { undoesActionId: d.id })).undoesActionId).toBe(d.id);
      }
    });

    it("test 4: an undo of a FAILED, UNKNOWN, NOT_STARTED, QUEUED or DISPATCHING action, or of an undo, is refused", async () => {
      for (const k of ["A", "B"]) {
        const t = ten[k] as UndoTenant;
        for (const end of ["NOT_STARTED", "QUEUED", "DISPATCHING", "FAILED", "UNKNOWN"] as const) {
          const o = await cmsOriginal(t, end);
          // The original is open (except FAILED): use the other site, which the scope check
          // would refuse later, so this proves the state is checked first.
          await expectDbError(cmsUndo(t, o, { siteId: t.site2 }), NOT_SUCCEEDED);
        }
        const df = await delegated(t, {}, "failed");
        await expectDbError(delegated(t, { undoesActionId: df.id }), NOT_SUCCEEDED);
        const du = await delegated(t, {}, "unknown");
        await expectDbError(delegated(t, { undoesActionId: du.id }), NOT_SUCCEEDED);
        // An undo that SUCCEEDED cannot be undone in turn.
        const o = await cmsOriginal(t, "SUCCEEDED");
        const u = await cmsUndo(t, o);
        await withOrg(app, t.org, async (tx) => {
          await authorize(tx, t, u);
          await queue(tx, t, u);
        });
        await event(t, u.id, "execution", "QUEUED", "DISPATCHING");
        await event(t, u.id, "execution", "DISPATCHING", "SUCCEEDED");
        await expectDbError(cmsUndo(t, await read(u.id)), /an undo cannot be undone/);
        const d = await delegated(t, {}, "succeeded");
        const du2 = await delegated(t, { undoesActionId: d.id }, "succeeded");
        await expectDbError(delegated(t, { undoesActionId: du2.id }), /an undo cannot be undone/);
      }
    });

    it("test 5: two live undos of one action cannot both exist, also when proposed concurrently", async () => {
      for (const k of ["A", "B"]) {
        const t = ten[k] as UndoTenant;
        const d = await delegated(t, {}, "succeeded");
        await delegated(t, { undoesActionId: d.id });
        await expectDbError(delegated(t, { undoesActionId: d.id }), LIVE);
      }
      // Concurrent: A's first proposal holds its transaction open; the original is locked FOR
      // UPDATE by it; A's second proposal waits and then fails on the index; B is not held up.
      const A = ten.A as UndoTenant;
      const B = ten.B as UndoTenant;
      const dA = await delegated(A, {}, "succeeded");
      const dB = await delegated(B, {}, "succeeded");
      const c1 = await pgx.adminPool.connect();
      const c2 = await pgx.adminPool.connect();
      try {
        const insertUndo = async (c: pg.PoolClient, t: UndoTenant, o: Action) => {
          await c.query("set role levyrail_app");
          await c.query("select set_config('app.org_id', $1, false)", [t.org]);
          const db = drizzle(c, { schema }) as unknown as Db;
          await insertDelegated(db, t, key("cc"), { undoesActionId: o.id });
        };
        await c1.query("begin");
        await insertUndo(c1, A, dA);
        // The original is locked by the inserting transaction (a foreign-key check alone takes
        // FOR KEY SHARE, which does not conflict with FOR NO KEY UPDATE).
        await expectDbError(
          pgx.adminPool.query("select 1 from actions where id = $1 for no key update nowait", [
            dA.id,
          ]),
          /could not obtain lock/,
        );
        // B's own undo goes through meanwhile.
        expect((await delegated(B, { undoesActionId: dB.id })).undoesActionId).toBe(dB.id);
        await c2.query("begin");
        const second = insertUndo(c2, A, dA).then(
          () => "inserted",
          (e: unknown) => e,
        );
        for (let i = 0; i < 250; i++) {
          const r = await pgx.adminPool.query<{ n: number }>(
            `select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and pid = $1`,
            [(c2 as unknown as { processID: number }).processID],
          );
          if ((r.rows[0]?.n ?? 0) > 0) break;
          if (i === 249) throw new Error("the second proposal never waited");
          await new Promise((r) => setTimeout(r, 20));
        }
        await c1.query("commit");
        // Drizzle wraps the driver's error: the unique violation is its cause.
        let err = (await second) as { code?: string; constraint?: string; cause?: unknown };
        while (err.code === undefined && err.cause !== undefined) err = err.cause as typeof err;
        expect([err.code, err.constraint]).toEqual(["23505", "actions_one_live_undo"]);
        await c2.query("rollback");
      } finally {
        await c1.query("rollback").catch(() => undefined);
        await c2.query("rollback").catch(() => undefined);
        await c1.query("reset role");
        await c2.query("reset role");
        c1.release();
        c2.release();
      }
      const rows = await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from actions where undoes_action_id = ${dA.id}`,
      );
      expect(rows[0]?.n).toBe(1);
    });

    it("test 6: a rejected, denied, expired, cancelled, invalidated or FAILED undo frees the original; a SUCCEEDED or UNKNOWN one does not", async () => {
      for (const k of ["A", "B"]) {
        const t = ten[k] as UndoTenant;
        const o = await cmsOriginal(t, "SUCCEEDED");
        // DENIED needs a DENY policy decision: the DENIED undo is in test 7.
        for (const to of ["REJECTED", "EXPIRED", "CANCELLED"]) {
          const u = await cmsUndo(t, o);
          await event(t, u.id, "authorization", "PENDING", to);
        }
        const inv = await cmsUndo(t, o);
        await withOrg(app, t.org, (tx) => authorize(tx, t, inv));
        await event(t, inv.id, "authorization", "AUTHORIZED", "INVALIDATED");
        const failed = await cmsUndo(t, o);
        await withOrg(app, t.org, async (tx) => {
          await authorize(tx, t, failed);
          await queue(tx, t, failed);
        });
        await event(t, failed.id, "execution", "QUEUED", "DISPATCHING");
        await event(t, failed.id, "execution", "DISPATCHING", "FAILED");
        // Then one that SUCCEEDED: it is closed, so only the live-undo index can refuse the next.
        const done = await cmsUndo(t, o);
        await withOrg(app, t.org, async (tx) => {
          await authorize(tx, t, done);
          await queue(tx, t, done);
        });
        await event(t, done.id, "execution", "QUEUED", "DISPATCHING");
        await event(t, done.id, "execution", "DISPATCHING", "SUCCEEDED");
        await expectDbError(cmsUndo(t, o), LIVE);
        // An UNKNOWN undo blocks a second one (a delegated original: no post to be busy).
        const d = await delegated(t, {}, "succeeded");
        const unknown = await delegated(t, { undoesActionId: d.id }, "unknown");
        expect(unknown.executionStatus).toBe("UNKNOWN");
        await expectDbError(delegated(t, { undoesActionId: d.id }), LIVE);
        // A delegated undo whose execution FAILED frees its original as well.
        const d2 = await delegated(t, {}, "succeeded");
        expect((await delegated(t, { undoesActionId: d2.id }, "failed")).executionStatus).toBe(
          "FAILED",
        );
        expect((await delegated(t, { undoesActionId: d2.id })).undoesActionId).toBe(d2.id);
      }
    });

    it("test 7: an undo with policy decision ALLOW is refused; REQUIRE_APPROVAL and DENY are not", async () => {
      // Two orgs of their own with a policy each (a policy binds every later action of its org).
      for (const name of ["P", "Q"]) {
        const t = await undoTenant(name);
        await withOrg(app, t.org, (tx) =>
          tx.insert(policies).values({
            orgId: t.org,
            document: { schema: "levyrail.policy.v9", name },
            documentHash: hex(`policy:${name}`),
            createdByUserId: t.user,
          }),
        );
        const d = await delegated(t, { policyVersion: 1 }, "succeeded");
        await expectDbError(
          delegated(t, { undoesActionId: d.id, policyVersion: 1, policyDecision: "ALLOW" }),
          /an undo always needs approval; its policy decision cannot be ALLOW/,
        );
        // DENY is final in its own transaction, and a DENIED undo frees the original (test 6).
        const k = key("deny");
        await withOrg(app, t.org, async (tx) => {
          const [u] = await tx
            .insert(actions)
            .values({
              orgId: t.org,
              type: "http.request",
              agentId: t.agent,
              apiKeyId: t.keys[0],
              idempotencyKey: k,
              fingerprint: hex(k),
              targetKind: "generic",
              executionMode: "delegated",
              snapshotSchema: "levyrail.action.v1",
              snapshotHash: hex(`snap:${k}`),
              expiresAt: new Date(T0.getTime() + HOUR),
              undoesActionId: d.id,
              policyVersion: 1,
              policyDecision: "DENY",
            })
            .returning();
          await tx.insert(actionEvents).values({
            orgId: t.org,
            actionId: u?.id ?? "",
            axis: "authorization",
            fromStatus: "PENDING",
            toStatus: "DENIED",
            actorKind: "system",
            source: "policy",
            occurredAt: T0,
          });
        });
        const ok = await delegated(t, {
          undoesActionId: d.id,
          policyVersion: 1,
          policyDecision: "REQUIRE_APPROVAL",
        });
        expect([ok.undoesActionId, ok.policyDecision]).toEqual([d.id, "REQUIRE_APPROVAL"]);
      }
    });

    it("test 12: an undo that SUCCEEDED with verification FAILED or UNKNOWN is live", async () => {
      for (const k of ["A", "B"]) {
        const t = ten[k] as UndoTenant;
        for (const [to, results] of [
          ["FAILED", [["rest_readback", "fail"]]],
          ["UNKNOWN", [["public_url", "unknown"]]],
        ] as const) {
          const o = await cmsOriginal(t, "SUCCEEDED");
          const u = await cmsUndo(t, o);
          await withOrg(app, t.org, async (tx) => {
            await authorize(tx, t, u);
            await queue(tx, t, u);
          });
          await event(t, u.id, "execution", "QUEUED", "DISPATCHING");
          await event(t, u.id, "execution", "DISPATCHING", "SUCCEEDED");
          await verification(t, u.id, to, results);
          expect((await read(u.id)).verificationStatus).toBe(to);
          await expectDbError(cmsUndo(t, o), LIVE);
        }
      }
    });

    it("the catalog: the index is the one of ADR-020 §2.3 and the trigger runs after the visibility and same-org checks", async () => {
      const [ix] = await queryRows<{ def: string }>(
        pgx.admin,
        sql`select indexdef as def from pg_indexes where indexname = 'actions_one_live_undo'`,
      );
      expect(ix?.def).toBe(
        "CREATE UNIQUE INDEX actions_one_live_undo ON public.actions USING btree (undoes_action_id) WHERE ((undoes_action_id IS NOT NULL) AND (authorization_status = ANY (ARRAY['PENDING'::text, 'AUTHORIZED'::text])) AND (execution_status <> 'FAILED'::text))",
      );
      const names = (
        await queryRows<{ name: string }>(
          pgx.admin,
          sql`select tgname::text as name from pg_trigger
             where tgrelid = 'public.actions'::regclass and not tgisinternal
               and (tgtype & 2) = 2 and (tgtype & 4) = 4
             order by tgname collate "C"`,
        )
      ).map((r) => r.name);
      const at = (x: string) => names.indexOf(x);
      expect(at("actions_same_org_undo")).toBeGreaterThanOrEqual(0);
      expect(at("actions_undo_original")).toBeGreaterThan(at("actions_same_org_undo"));
      expect(at("actions_undo_original")).toBeGreaterThan(at("actions_same_org"));
      const [def] = await queryRows<{ def: string }>(
        pgx.admin,
        sql`select pg_get_triggerdef(oid) as def from pg_trigger
           where tgrelid = 'public.actions'::regclass and tgname = 'actions_undo_original'`,
      );
      expect(def?.def).toBe(
        "CREATE TRIGGER actions_undo_original BEFORE INSERT ON public.actions FOR EACH ROW WHEN ((new.undoes_action_id IS NOT NULL)) EXECUTE FUNCTION check_action_undo()",
      );
    });
  },
);
