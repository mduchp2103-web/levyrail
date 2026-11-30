// LEV-013 A4.4b (docs/lev-013/spec.md §6.2; ADR-006 §2.4, §5 item 7): the worker resolves the
// adapter of the stored action from the registry. Two tenants with one site each, PGlite, an
// in-memory CMS. The LEV-002/LEV-003 suites run unedited beside this file.
import {
  type Adapter,
  type AdapterContext,
  cmsPublishAdapter,
  createRegistry,
  customAdapter,
  httpRequestAdapter,
} from "@levyrail/actions-core";
import type { CmsPost, CmsSiteRef } from "@levyrail/contracts";
import {
  type Db,
  actionEvents,
  actions,
  claimJobs,
  decideApproval,
  jobs,
  openWorkflow,
  proposeAction,
  publishAttempts,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_REGISTRY, runDispatch, runReconcile, tick } from "../src/index.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { freshPglite } from "../../../packages/db/test/pglite.js";
import { MemoryCms } from "./cms.js";

let db: Db;
let A: Tenant;
let B: Tenant;
let cms: MemoryCms;
let reads: { site: string; postId: string }[];
const now = T0;
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const reader = {
  readPost: (site: CmsSiteRef, postId: string): Promise<CmsPost> => {
    reads.push({ site: site.id, postId });
    return cms.readPost(site, postId);
  },
};
const deps = (registry?: ReturnType<typeof createRegistry>) => ({
  db,
  reader,
  writer: cms,
  now: () => now,
  ...(registry === undefined ? {} : { registry }),
});

beforeEach(async () => {
  ({ db } = await freshPglite());
  A = await tenant(db, "A", 2);
  B = await tenant(db, "B", 2);
  cms = new MemoryCms();
  reads = [];
});

async function approved(t: Tenant, key: string) {
  return withOrg(db, t.org, async (tx) => {
    const w = await openWorkflow(
      tx,
      { orgId: t.org, agentId: t.agent },
      { idempotencyKey: key, siteId: t.site },
      T0,
    );
    const p = await proposeAction(
      tx,
      cms,
      { orgId: t.org, agentId: t.agent },
      {
        idempotencyKey: key,
        workflowId: w.workflowId,
        title: `T ${key}`,
        content: `Body ${key}`,
        expiresAt: at(60),
      },
      T0,
    );
    await decideApproval(
      tx,
      { orgId: t.org, userId: t.user },
      p.actionId,
      { decision: "approve", snapshotHash: p.snapshotHash },
      T0,
    );
    return p.actionId;
  });
}
const execution = async (id: string) =>
  (await db.select().from(actions).where(eq(actions.id, id)))[0]?.executionStatus;
const attempts = async (id: string) =>
  (await db.select().from(publishAttempts).where(eq(publishAttempts.actionId, id))).length;
/** What recordDispatchOutcome wrote for the attempt: the data of the outcome event. */
const outcome = async (id: string) =>
  (await db.select().from(actionEvents).where(eq(actionEvents.actionId, id)))
    .filter((e) => e.axis === "execution" && e.fromStatus === "DISPATCHING")
    .map((e) => e.data as Record<string, unknown>);
const claimOne = async (kind: string) => {
  const j = (await claimJobs(db, now, 60, 10)).find((x) => x.kind === kind);
  if (j === undefined) throw new Error(`no ${kind} job`);
  return j;
};

/** The CMS adapter with its calls recorded, optionally with `execute` / `observe_result` replaced. */
function spied(over: Partial<Pick<Adapter, "execute" | "observe_result">> = {}) {
  const calls: { method: "execute" | "observe_result"; ctx: AdapterContext }[] = [];
  const base = cmsPublishAdapter;
  const adapter: Adapter = {
    ...base,
    execute: (ctx) => {
      calls.push({ method: "execute", ctx });
      if (over.execute !== undefined) return over.execute(ctx);
      if (base.execute === undefined) throw new Error("no execute");
      return base.execute(ctx);
    },
    observe_result: (ctx) => {
      calls.push({ method: "observe_result", ctx });
      if (over.observe_result !== undefined) return over.observe_result(ctx);
      if (base.observe_result === undefined) throw new Error("no observe_result");
      return base.observe_result(ctx);
    },
  };
  return { calls, registry: createRegistry([adapter, httpRequestAdapter, customAdapter]) };
}

describe("the worker through the adapter registry", () => {
  it("the default registry holds the three built-in adapters", () => {
    expect(DEFAULT_REGISTRY.resolve("cms.publish_post", "managed")).toBe(cmsPublishAdapter);
    expect(DEFAULT_REGISTRY.resolve("http.request", "delegated")).toBe(httpRequestAdapter);
    expect(DEFAULT_REGISTRY.resolve("custom.anything", "delegated")).toBe(customAdapter);
  });

  it("two tenants, two sites: each write is one adapter call with its own org, site and snapshot", async () => {
    const a = await approved(A, "a");
    const b = await approved(B, "b");
    const s = spied();
    const results = await tick(deps(s.registry), 60, 10);
    expect(results.map((r) => r.result)).toEqual(["published", "published"]);
    expect(cms.writes).toBe(2);
    expect([await execution(a), await execution(b)]).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    const seen = s.calls.map((c) => {
      const snap = c.ctx.snapshot as { org_id: string; site_id: string; title: string };
      const site = (c.ctx.ports as { cms_site: CmsSiteRef }).cms_site;
      return [
        c.method,
        c.ctx.org_id,
        c.ctx.action_id,
        site.id,
        snap.org_id,
        snap.site_id,
        snap.title,
      ];
    });
    expect(seen.sort()).toEqual(
      [
        ["execute", A.org, a, A.site, A.org, A.site, "T a"],
        ["execute", B.org, b, B.site, B.org, B.site, "T b"],
      ].sort(),
    );
    for (const c of s.calls)
      expect(c.ctx.credential_ref).toBe(
        (c.ctx.ports as { cms_site: CmsSiteRef }).cms_site.credentialRef,
      );
    // The attempt record is the adapter's own, as before (ADR-006 §2.4).
    for (const id of [a, b]) {
      expect(await attempts(id)).toBe(1);
      expect(await outcome(id)).toMatchObject([{ attempt_no: 1, outcome: "succeeded" }]);
    }
  });

  it("a write that times out, through the registry: UNKNOWN, one write; the read-back concludes it (ADR-006 §5 item 7)", async () => {
    const a = await approved(A, "a");
    const s = spied();
    cms.mode = "timeout_after_write";
    expect(await runDispatch(deps(s.registry), await claimOne("dispatch"))).toBe("unknown");
    expect(await execution(a)).toBe("UNKNOWN");
    expect(cms.writes).toBe(1);
    expect(await runReconcile(deps(s.registry), await claimOne("reconcile"))).toBe("succeeded");
    expect(await execution(a)).toBe("SUCCEEDED");
    expect(cms.writes).toBe(1);
    expect(s.calls.map((c) => c.method)).toEqual(["execute", "observe_result"]);
    // The reconcile call has no writer at all.
    const observe = s.calls[1]?.ctx.ports as Record<string, unknown>;
    expect(Object.keys(observe).sort()).toEqual(["cms_reader", "cms_site"]);
  });

  it("no adapter for the type: nothing is read, recorded or written, and the action is not dispatched", async () => {
    const a = await approved(A, "a");
    const none = createRegistry([httpRequestAdapter, customAdapter]);
    expect(await runDispatch(deps(none), await claimOne("dispatch"))).toBe("skipped");
    expect([cms.writes, reads.length]).toEqual([0, 0]);
    expect(await attempts(a)).toBe(0);
    expect(await execution(a)).toBe("QUEUED");
    // Tenant B with the full registry is served as usual.
    const b = await approved(B, "b");
    expect((await tick(deps(), 60, 10)).map((r) => r.result)).toContain("published");
    expect(await execution(b)).toBe("SUCCEEDED");
    expect(await execution(a)).toBe("QUEUED");
  });

  it("no adapter for the type at reconcile: nothing is read and nothing is concluded", async () => {
    const a = await approved(A, "a");
    cms.mode = "timeout_after_write";
    expect(await runDispatch(deps(), await claimOne("dispatch"))).toBe("unknown");
    const before = reads.length;
    const none = createRegistry([httpRequestAdapter, customAdapter]);
    expect(await runReconcile(deps(none), await claimOne("reconcile"))).toBe("skipped");
    expect(reads.length).toBe(before);
    expect(await execution(a)).toBe("UNKNOWN");
    expect((await db.select().from(jobs)).filter((j) => j.kind === "reconcile")).toHaveLength(1);
  });

  it("an adapter that throws may have written: UNKNOWN, never FAILED, never a second call", async () => {
    const a = await approved(A, "a");
    const s = spied({ execute: () => Promise.reject(new Error("boom")) });
    expect(await runDispatch(deps(s.registry), await claimOne("dispatch"))).toBe("unknown");
    expect(await execution(a)).toBe("UNKNOWN");
    expect(s.calls.filter((c) => c.method === "execute")).toHaveLength(1);
    expect(await attempts(a)).toBe(1);
    expect(await outcome(a)).toEqual([
      { attempt_no: 1, outcome: "unknown", reason: "adapter_error" },
    ]);
  });

  it("a refusal before any call (misconfigured adapter) is FAILED with no write", async () => {
    const a = await approved(A, "a");
    const s = spied({
      execute: () => Promise.resolve({ kind: "failed", code: "adapter_misconfigured" }),
    });
    expect(await runDispatch(deps(s.registry), await claimOne("dispatch"))).toBe("failed");
    expect(await execution(a)).toBe("FAILED");
    expect(cms.writes).toBe(0);
    expect(await outcome(a)).toEqual([
      { attempt_no: 1, outcome: "failed", error_class: "adapter_misconfigured", http_status: null },
    ]);
  });

  it("a detail that contradicts the adapter's verdict is not trusted: the verdict decides", async () => {
    const a = await approved(A, "a");
    const post: CmsPost = {
      postId: "1",
      status: "publish",
      version: "v",
      title: "x",
      content: "y",
      link: "https://example.com/x",
    };
    const s = spied({
      execute: () =>
        Promise.resolve({ kind: "unknown", code: "timeout", detail: { kind: "succeeded", post } }),
    });
    expect(await runDispatch(deps(s.registry), await claimOne("dispatch"))).toBe("unknown");
    expect(await execution(a)).toBe("UNKNOWN");
    expect(await outcome(a)).toEqual([{ attempt_no: 1, outcome: "unknown", reason: "timeout" }]);
    expect((await db.select().from(jobs)).some((j) => j.kind === "verify")).toBe(false);
  });

  it("an inconclusive or failing read-back keeps UNKNOWN and schedules the next read", async () => {
    const a = await approved(A, "a");
    cms.mode = "timeout_after_write";
    expect(await runDispatch(deps(), await claimOne("dispatch"))).toBe("unknown");
    const steps = [
      () => Promise.resolve({ kind: "inconclusive" as const, code: "read_failed" }),
      () => Promise.reject(new Error("boom")),
    ];
    for (const [i, observe_result] of steps.entries()) {
      const s = spied({ observe_result });
      const later = at(1000 * (i + 1));
      const job = (await claimJobs(db, later, 60, 10)).find((x) => x.kind === "reconcile");
      if (job === undefined) throw new Error("no reconcile job");
      expect(await runReconcile({ ...deps(s.registry), now: () => later }, job)).toBe(
        "retry_scheduled",
      );
      expect(await execution(a)).toBe("UNKNOWN");
      expect(s.calls.map((c) => c.method)).toEqual(["observe_result"]);
    }
    expect(cms.writes).toBe(1);
  });
});
