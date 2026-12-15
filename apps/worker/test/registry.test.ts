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
import {
  notionCreatePageAdapter,
  searchConsoleSubmitSitemapAdapter,
  shopifyPublishArticleAdapter,
  shopifyPublishProductAdapter,
} from "@levyrail/connectors-verified";
import type { CmsPost, CmsPublishRequest, CmsSiteRef, CmsWriteResult } from "@levyrail/contracts";
import {
  type Db,
  actionEvents,
  actionSnapshots,
  actions,
  claimJobs,
  cmsSites,
  decideApproval,
  jobs,
  openWorkflow,
  proposeAction,
  publishAttempts,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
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
let written: { site: string; credentialRef: string; title: string }[];
const now = T0;
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const reader = {
  readPost: (site: CmsSiteRef, postId: string): Promise<CmsPost> => {
    reads.push({ site: site.id, postId });
    return cms.readPost(site, postId);
  },
};
/** The in-memory CMS, with the site and credential every write was really sent with. */
const writer = {
  publishPost: (site: CmsSiteRef, request: CmsPublishRequest): Promise<CmsWriteResult> => {
    written.push({ site: site.id, credentialRef: site.credentialRef, title: request.title });
    return cms.publishPost(site, request);
  },
};
const deps = (registry?: ReturnType<typeof createRegistry>) => ({
  db,
  reader,
  writer,
  now: () => now,
  ...(registry === undefined ? {} : { registry }),
});

beforeEach(async () => {
  ({ db } = await freshPglite());
  A = await tenant(db, "A", 2);
  B = await tenant(db, "B", 2);
  cms = new MemoryCms();
  reads = [];
  written = [];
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

  it("the default registry holds the Search Console and F1c connector types, delegated only", () => {
    for (const [type, adapter] of [
      ["search_console.submit_sitemap", searchConsoleSubmitSitemapAdapter],
      ["notion.create_page", notionCreatePageAdapter],
      ["shopify.publish_product", shopifyPublishProductAdapter],
      ["shopify.publish_article", shopifyPublishArticleAdapter],
    ] as const) {
      expect(DEFAULT_REGISTRY.resolve(type, "delegated"), type).toBe(adapter);
      // The agent runs these with its own access: Levyrail never executes one.
      expect(DEFAULT_REGISTRY.resolve(type, "managed"), type).toEqual({
        refused: "execution_mode_not_allowed",
      });
    }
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
    // What the writer itself was called with: each tenant's own site and credential, once.
    const siteRows = await db.select().from(cmsSites);
    const ref = (id: string) => siteRows.find((r) => r.id === id)?.credentialRef ?? "";
    expect([...written].sort((x, y) => x.title.localeCompare(y.title))).toEqual([
      { site: A.site, credentialRef: ref(A.site), title: "T a" },
      { site: B.site, credentialRef: ref(B.site), title: "T b" },
    ]);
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

  it("the real adapter, wired to another tenant's site: nothing is written anywhere, the action is FAILED", async () => {
    const a = await approved(A, "a");
    const [other] = await db.select().from(cmsSites).where(eq(cmsSites.id, B.site));
    if (other === undefined) throw new Error("no site of B");
    // A wiring fault: the worker hands tenant A's snapshot to the adapter with tenant B's site.
    const s = spied({
      execute: (ctx) => {
        if (cmsPublishAdapter.execute === undefined) throw new Error("no execute");
        return cmsPublishAdapter.execute({
          ...ctx,
          ports: {
            ...ctx.ports,
            cms_site: { id: other.id, baseUrl: other.baseUrl, credentialRef: other.credentialRef },
          },
        });
      },
    });
    expect(await runDispatch(deps(s.registry), await claimOne("dispatch"))).toBe("failed");
    expect([cms.writes, written.length]).toEqual([0, 0]);
    expect(await execution(a)).toBe("FAILED");
    expect(await outcome(a)).toEqual([
      { attempt_no: 1, outcome: "failed", error_class: "adapter_misconfigured", http_status: null },
    ]);
  });

  it("an action without a snapshot row still reaches the database checks: stopped, job ended, no write", async () => {
    const a = await approved(A, "a");
    // No write path makes such an action; the owner removes the row with the triggers off.
    await db.execute(sql`alter table action_snapshots disable trigger user`);
    await db.delete(actionSnapshots).where(eq(actionSnapshots.actionId, a));
    await db.execute(sql`alter table action_snapshots enable trigger user`);
    const s = spied();
    expect(await runDispatch(deps(s.registry), await claimOne("dispatch"))).toBe("stopped");
    expect([cms.writes, s.calls.length]).toEqual([0, 0]);
    expect((await db.select().from(actions).where(eq(actions.id, a)))[0]?.authorizationStatus).toBe(
      "INVALIDATED",
    );
    expect((await db.select().from(jobs)).map((j) => `${j.kind}:${j.status}`)).toEqual([
      "dispatch:cancelled",
    ]);
  });

  it("reconcile of an action whose snapshot row is gone: nothing is read, the job ends", async () => {
    const a = await approved(A, "a");
    cms.mode = "timeout_after_write";
    expect(await runDispatch(deps(), await claimOne("dispatch"))).toBe("unknown");
    await db.execute(sql`alter table action_snapshots disable trigger user`);
    await db.delete(actionSnapshots).where(eq(actionSnapshots.actionId, a));
    await db.execute(sql`alter table action_snapshots enable trigger user`);
    const before = reads.length;
    const s = spied();
    expect(await runReconcile(deps(s.registry), await claimOne("reconcile"))).toBe("not_unknown");
    expect([reads.length - before, s.calls.length, cms.writes]).toEqual([0, 0, 1]);
    expect(
      (await db.select().from(jobs))
        .filter((j) => j.status !== "done")
        .filter((j) => j.kind !== "receipt_sign" && j.kind !== "receipt_resign"),
    ).toEqual([]);
  });

  it("an incomplete detail is not recorded as if it were complete", async () => {
    // Two tenants of their own, with a draft for every case.
    const X = await tenant(db, "X", 4);
    const Y = await tenant(db, "Y", 4);
    type Result = Awaited<ReturnType<NonNullable<Adapter["execute"]>>>;
    const cases: [Result, string, Record<string, unknown>][] = [
      // A failure whose detail lacks its fields: the adapter's own code is what is recorded.
      [
        { kind: "failed", code: "http_4xx", detail: { kind: "failed" } },
        "FAILED",
        { attempt_no: 1, outcome: "failed", error_class: "http_4xx", http_status: null },
      ],
      [
        { kind: "failed", code: "http_4xx", detail: { kind: "failed", httpStatus: 403 } },
        "FAILED",
        { attempt_no: 1, outcome: "failed", error_class: "http_4xx", http_status: null },
      ],
      [
        {
          kind: "failed",
          code: "http_4xx",
          detail: { kind: "failed", errorClass: "x", httpStatus: "403" },
        },
        "FAILED",
        { attempt_no: 1, outcome: "failed", error_class: "http_4xx", http_status: null },
      ],
      // A success that cannot be recorded in full is not a success yet: the read-back decides.
      [
        { kind: "succeeded", external_action_id: "1", detail: { kind: "succeeded" } },
        "UNKNOWN",
        { attempt_no: 1, outcome: "unknown", reason: "adapter_no_detail" },
      ],
      [
        { kind: "succeeded", external_action_id: "1" },
        "UNKNOWN",
        { attempt_no: 1, outcome: "unknown", reason: "adapter_no_detail" },
      ],
      [
        { kind: "unknown", code: "timeout", detail: { kind: "unknown", reason: 7 } },
        "UNKNOWN",
        { attempt_no: 1, outcome: "unknown", reason: "timeout" },
      ],
    ];
    for (const [i, [result, status, data]] of cases.entries()) {
      const id = await approved(i % 2 === 0 ? X : Y, `k${String(i)}`);
      const s = spied({ execute: () => Promise.resolve(result) });
      await runDispatch(deps(s.registry), await claimOne("dispatch"));
      expect([i, await execution(id)]).toEqual([i, status]);
      expect(await outcome(id)).toEqual([data]);
    }
    expect(cms.writes).toBe(0);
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
