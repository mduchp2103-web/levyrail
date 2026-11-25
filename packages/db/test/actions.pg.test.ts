// REAL POSTGRES group: the action functions under role levyrail_app (LEV-002a-2).
import { afterAll, beforeAll, expect, it } from "vitest";
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import {
  ActionError,
  type Db,
  approvals,
  beginDispatch,
  cancelAction,
  claimJobs,
  createApiKey,
  decideApproval,
  jobs,
  openWorkflow,
  proposeAction,
  publishAttempts,
  readReceipt,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const cms: CmsReader = {
  readPost: (): Promise<CmsPost> =>
    Promise.resolve({
      postId: "",
      status: "draft",
      version: "v1",
      title: "",
      content: "",
      link: "",
    }),
};
const PEPPER = "p".repeat(40);
const at = (ms: number) => new Date(T0.getTime() + ms);

describePg("action functions (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 6, org));
    }
  });

  afterAll(async () => {
    await pgx.close();
  });

  const propose = (k: "A" | "B", key: string) =>
    withOrg(app, ten[k].org, async (tx) => {
      const p = { orgId: ten[k].org, agentId: ten[k].agent };
      const w = await openWorkflow(tx, p, { idempotencyKey: `w-${key}`, siteId: ten[k].site }, T0);
      return proposeAction(
        tx,
        cms,
        p,
        {
          idempotencyKey: key,
          workflowId: w.workflowId,
          title: "t",
          content: key,
          expiresAt: at(3_600_000),
        },
        T0,
      );
    });
  const approve = (k: "A" | "B", actionId: string, hash: string) =>
    withOrg(app, ten[k].org, (tx) =>
      decideApproval(
        tx,
        { orgId: ten[k].org, userId: ten[k].user },
        actionId,
        { decision: "approve", snapshotHash: hash },
        T0,
      ),
    );
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
      return "ok";
    } catch (e) {
      return e instanceof ActionError ? e.code : String(e);
    }
  };

  it("tenant B cannot read or decide tenant A's action, nor see its jobs or approvals", async () => {
    const a = await propose("A", "iso");
    expect(
      await codeOf(withOrg(app, ten.B.org, (tx) => readReceipt(tx, ten.B.org, a.actionId))),
    ).toBe("not_found");
    expect(
      await codeOf(withOrg(app, ten.B.org, (tx) => readReceipt(tx, ten.A.org, a.actionId))),
    ).toBe("not_found");
    expect(await codeOf(approve("B", a.actionId, a.snapshotHash))).toBe("not_found");
    await approve("A", a.actionId, a.snapshotHash);
    const seen = await withOrg(app, ten.B.org, async (tx) => [
      (await tx.select().from(jobs)).length,
      (await tx.select().from(approvals)).length,
    ]);
    expect(seen).toEqual([0, 0]);
  });

  it("two approvers at once: exactly one decision", async () => {
    const a = await propose("A", "twice");
    const r = await Promise.allSettled([
      approve("A", a.actionId, a.snapshotHash),
      approve("A", a.actionId, a.snapshotHash),
    ]);
    expect(r.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("cancel racing the dispatch claim: exactly one side wins", async () => {
    const a = await propose("A", "race");
    await approve("A", a.actionId, a.snapshotHash);
    const [job] = (await claimJobs(app, at(1000), 60)).filter((j) => j.actionId === a.actionId);
    if (job === undefined) throw new Error("no job");
    const [cancel, dispatch] = await Promise.allSettled([
      withOrg(app, ten.A.org, (tx) =>
        cancelAction(tx, { orgId: ten.A.org, agentId: ten.A.agent }, a.actionId, at(1000)),
      ),
      withOrg(app, ten.A.org, (tx) => beginDispatch(tx, cms, job, at(1000))),
    ]);
    const cancelled = cancel.status === "fulfilled";
    const dispatched = dispatch.status === "fulfilled" && dispatch.value.outcome === "dispatch";
    expect(cancelled !== dispatched).toBe(true);
    const attempts = await withOrg(app, ten.A.org, (tx) => tx.select().from(publishAttempts));
    expect(attempts.filter((x) => x.actionId === a.actionId)).toHaveLength(dispatched ? 1 : 0);
  });

  it("an agent key cannot hold approvals:decide", async () => {
    await expect(
      withOrg(app, ten.A.org, (tx) =>
        createApiKey(tx, ten.A.org, ["approvals:decide"], { pepper: PEPPER, agentId: ten.A.agent }),
      ),
    ).rejects.toThrow();
    const human = await withOrg(app, ten.A.org, (tx) =>
      createApiKey(tx, ten.A.org, ["approvals:decide"], { pepper: PEPPER, userId: ten.A.user }),
    );
    expect(human.prefix).toMatch(/^lr_test_/);
  });
});
