// REAL POSTGRES. ADR-020 §3.2, §5 test 28 (second half), migration 0148: the evidence key of an
// undo is `(org_id, provider, "<object_id>#undo")`. An undo's passed connector read neither takes
// nor collides with its original's key; a second undo that reads the same object is
// `object_reused`; the key is per org. The stored evidence keeps the provider's real object id.
// Two tenants (rule 16).
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  connectorEvidenceKeys,
  jobs,
  recordVerification,
  settleConnectorObjects,
  verificationResults,
  withOrg,
} from "../src/index.js";
import { T0, authorize, queue } from "./action-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { type Action, type UndoTenant, undoFixtures } from "./undo-fixtures.js";

const T1 = new Date(T0.getTime() + 1000);
const read = (objectId: string): CheckOutcome => ({
  check: "connector_read",
  result: "pass",
  evidence: { provider: "notion", verdict: "pass", object_id: objectId },
  checkedAt: T1,
});
const rest: CheckOutcome = {
  check: "rest_readback",
  result: "pass",
  evidence: { status: "publish" },
  checkedAt: T1,
};
const page: CheckOutcome = {
  check: "public_url",
  result: "pass",
  addressClass: "public",
  evidence: { url: "https://alpha.example/p/1" },
  checkedAt: T1,
};

describePg("the evidence key of an undo (0148, real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("KeA");
    ten.B = await fx.undoTenant("KeB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** An undo of `o` brought to SUCCEEDED, with a plan of the one connector read. */
  const succeededUndo = async (t: UndoTenant, o: Action): Promise<Action> => {
    const u = await fx.cmsUndo(t, o, { plannedChecks: ["connector_read"] });
    await withOrg(pgx.app, t.org, async (tx) => {
      await authorize(tx, t, u);
      await queue(tx, t, u);
    });
    await fx.event(t, u.id, "execution", "QUEUED", "DISPATCHING");
    await fx.event(t, u.id, "execution", "DISPATCHING", "SUCCEEDED");
    return u;
  };
  /** Records `checks` for `a` through its own claimed verify job, as the worker does. */
  const verify = async (t: UndoTenant, a: Action, checks: readonly CheckOutcome[]) => {
    const db = pgx.worker;
    const [j] = await withOrg(db, t.org, (tx) =>
      tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId: a.id, runAfter: T0 })
        .returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      db,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    const held = { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId: a.id };
    return withOrg(db, t.org, (tx) => recordVerification(tx, held, checks, T1));
  };
  const keys = (org: string) =>
    pgx.admin
      .select({
        objectId: connectorEvidenceKeys.objectId,
        actionId: connectorEvidenceKeys.actionId,
      })
      .from(connectorEvidenceKeys)
      .where(eq(connectorEvidenceKeys.orgId, org));
  const evidence = async (actionId: string) =>
    (
      await pgx.admin
        .select({ result: verificationResults.result, evidence: verificationResults.evidence })
        .from(verificationResults)
        .where(
          and(
            eq(verificationResults.actionId, actionId),
            eq(verificationResults.check, "connector_read"),
          ),
        )
    )[0];

  it("test 28: an undo's read of its original's object takes `<id>#undo`, in each org", async () => {
    for (const t of [ten.A, ten.B]) {
      const o = await fx.cmsOriginal(t, "SUCCEEDED");
      expect(await verify(t, o, [rest, page, read("page-1")])).toBe("VERIFIED");
      const u = await succeededUndo(t, o);
      expect(await verify(t, u, [read("page-1")])).toBe("VERIFIED");
      expect(await keys(t.org)).toEqual(
        expect.arrayContaining([
          { objectId: "page-1", actionId: o.id },
          { objectId: "page-1#undo", actionId: u.id },
        ]),
      );
      // The evidence keeps the provider's real id; only the key carries the suffix.
      expect(await evidence(u.id)).toEqual({
        result: "pass",
        evidence: { provider: "notion", verdict: "pass", object_id: "page-1" },
      });
    }
  });

  it("a second undo that reads the same object is object_reused; another org's is not", async () => {
    const t = ten.A;
    const first = await succeededUndo(t, await fx.cmsOriginal(t, "SUCCEEDED"));
    expect(await verify(t, first, [read("page-2")])).toBe("VERIFIED");
    const second = await succeededUndo(t, await fx.cmsOriginal(t, "SUCCEEDED"));
    expect(await verify(t, second, [read("page-2")])).toBe("FAILED");
    expect(await evidence(second.id)).toEqual({
      result: "fail",
      evidence: {
        provider: "notion",
        verdict: "mismatch",
        object_id: "page-2",
        failed: "object_reused",
      },
    });
    // A forward action that reads an object an undo already holds as `#undo` takes the plain key.
    const forward = await fx.cmsOriginal(t, "SUCCEEDED");
    expect(await verify(t, forward, [rest, page, read("page-2")])).toBe("VERIFIED");

    expect(await keys(t.org)).toEqual(
      expect.arrayContaining([
        { objectId: "page-2", actionId: forward.id },
        { objectId: "page-2#undo", actionId: first.id },
      ]),
    );

    const other = await succeededUndo(ten.B, await fx.cmsOriginal(ten.B, "SUCCEEDED"));
    expect(await verify(ten.B, other, [read("page-2")])).toBe("VERIFIED");
  });

  it("settleConnectorObjects looks up the same key: an undo's read of its original's object passes", async () => {
    const t = ten.B;
    const o = await fx.cmsOriginal(t, "SUCCEEDED");
    expect(await verify(t, o, [rest, page, read("page-3")])).toBe("VERIFIED");
    const u = await succeededUndo(t, o);
    const settle = (a: Action) =>
      withOrg(pgx.worker, t.org, (tx) => settleConnectorObjects(tx, t.org, a.id, [read("page-3")]));
    expect((await settle(u)).map((c) => c.result)).toEqual(["pass"]);
    expect(await verify(t, u, [read("page-3")])).toBe("VERIFIED");
    const second = await succeededUndo(t, await fx.cmsOriginal(t, "SUCCEEDED"));
    expect(await settle(second)).toEqual([
      {
        ...read("page-3"),
        result: "fail",
        evidence: { ...read("page-3").evidence, verdict: "mismatch", failed: "object_reused" },
      },
    ]);
  });
});
