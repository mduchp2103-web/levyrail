// REAL POSTGRES: the daily action quota inside proposeAction (ADR-005 §2.10; migration 0029).
// One unit is taken with the action row, in the same savepoint. Two tenants, two sites.
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ActionError, type Db, actions, proposeAction, withOrg } from "../src/index.js";
import { T0, type Tenant, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

class Cms implements CmsReader {
  status: CmsPost["status"] = "draft";
  readPost(_site: { id: string }, postId: string): Promise<CmsPost> {
    return Promise.resolve({
      postId,
      status: this.status,
      version: "2027-03-04T09:00:00",
      title: "",
      content: "",
      link: `https://site.example/?p=${postId}`,
    });
  }
}

describePg("daily action quota in proposeAction (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B" | "C" | "D", Tenant>;
  const cms = new Cms();
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B", "C", "D"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 30, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  type K = keyof typeof ten;
  const newWorkflow = (k: K) =>
    withOrg(app, ten[k].org, (tx) => workflow(tx, ten[k], `w${String(++n)}`));
  const propose = (k: K, workflowId: string, key: string, limit: number | undefined) =>
    withOrg(app, ten[k].org, (tx) =>
      proposeAction(
        tx,
        cms,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: key,
          workflowId,
          title: "Title",
          content: "Body",
          expiresAt: new Date(T0.getTime() + 3_600_000),
          ...(limit === undefined ? {} : { dailyActionLimit: limit }),
        },
        T0,
      ),
    );
  /** "created" | "replay" | the ActionError code | the database error text. */
  const outcome = (p: ReturnType<typeof propose>) =>
    p.then(
      (r) => (r.created ? "created" : "replay"),
      (e: unknown) => {
        if (e instanceof ActionError) return e.code;
        const out: string[] = [];
        for (let x: unknown = e; x instanceof Error; x = x.cause) out.push(x.message);
        return out.join(" <- ");
      },
    );
  const used = async (k: K) =>
    Number(
      (
        await queryRows<{ n: string }>(
          pgx.admin,
          sql`select coalesce(sum(actions), 0)::text as n from org_daily_usage where org_id = ${ten[k].org}`,
        )
      )[0]?.n,
    );
  const rows = async (k: K) =>
    (await pgx.admin.select().from(actions).where(eq(actions.orgId, ten[k].org))).length;

  it("creates up to the limit, then refuses with nothing written; the other tenant is unaffected", async () => {
    for (let i = 0; i < 3; i++)
      expect(await outcome(propose("A", (await newWorkflow("A")).id, `a${String(i)}`, 3))).toBe(
        "created",
      );
    expect(await outcome(propose("A", (await newWorkflow("A")).id, "a3", 3))).toBe(
      "quota_exceeded",
    );
    expect([await used("A"), await rows("A")]).toEqual([3, 3]);
    expect(await outcome(propose("B", (await newWorkflow("B")).id, "b0", 3))).toBe("created");
    expect([await used("B"), await rows("B")]).toEqual([1, 1]);
    // A higher limit lets A continue the same day; a zero limit refuses everything.
    expect(await outcome(propose("A", (await newWorkflow("A")).id, "a4", 4))).toBe("created");
    expect(await outcome(propose("B", (await newWorkflow("B")).id, "b1", 0))).toBe(
      "quota_exceeded",
    );
  });

  it("a replay costs nothing and still answers at a full quota", async () => {
    const w = await newWorkflow("C");
    expect(await outcome(propose("C", w.id, "same", 1))).toBe("created");
    const before = [await used("C"), await rows("C")];
    for (let i = 0; i < 3; i++) expect(await outcome(propose("C", w.id, "same", 1))).toBe("replay");
    expect(await outcome(propose("C", w.id, "same", 0))).toBe("replay");
    expect([await used("C"), await rows("C")]).toEqual(before);
    // The same key with another input is a conflict, not a quota answer, and costs nothing.
    const other = await newWorkflow("C");
    expect(await outcome(propose("C", other.id, "same", 1))).toBe("idempotency_conflict");
    expect([await used("C"), await rows("C")]).toEqual(before);
  });

  // Guards against a take outside the request's transaction (a middleware). The placement
  // inside the insert's savepoint is what the concurrent cases below pin.
  it("a refused proposal returns its unit: unknown workflow, published draft, post already open", async () => {
    const before = [await used("A"), await rows("A")];
    const limit = (before[0] ?? 0) + 5;
    expect(await outcome(propose("A", "0190f5d2-0000-7000-8000-00000000dead", "x1", limit))).toBe(
      "not_found",
    );
    // Another tenant's workflow is not found either, and nothing of B moves.
    const wb = await newWorkflow("B");
    const usedB = await used("B");
    expect(await outcome(propose("A", wb.id, "x2", limit))).toBe("not_found");
    cms.status = "publish";
    expect(await outcome(propose("A", (await newWorkflow("A")).id, "x3", limit))).toBe(
      "draft_not_editable",
    );
    cms.status = "draft";
    // The unit is taken, then the insert hits the one-open-action-per-post rule: both roll back.
    const w = await newWorkflow("A");
    expect(await outcome(propose("A", w.id, "x4", limit))).toBe("created");
    expect(await outcome(propose("A", w.id, "x5", limit))).toMatch(/actions_one_open_per_post/);
    expect([await used("A"), await rows("A")]).toEqual([
      (before[0] ?? 0) + 1,
      (before[1] ?? 0) + 1,
    ]);
    expect(await used("B")).toBe(usedB);
  });

  it("eight concurrent proposals with two units left: exactly two actions", async () => {
    const start = await used("D");
    const ws = [];
    for (let i = 0; i < 8; i++) ws.push(await newWorkflow("D"));
    const results = await Promise.all(
      ws.map((w, i) => outcome(propose("D", w.id, `c${String(i)}`, start + 2))),
    );
    expect(results.filter((r) => r === "created")).toHaveLength(2);
    expect(results.filter((r) => r === "quota_exceeded")).toHaveLength(6);
    expect([await used("D"), await rows("D")]).toEqual([start + 2, 2]);
  });

  it("six identical concurrent requests with one unit left: one action, the rest replay it, none is refused", async () => {
    const start = await used("D");
    const startRows = await rows("D");
    const w = await newWorkflow("D");
    const results = await Promise.all(
      Array.from({ length: 6 }, () => outcome(propose("D", w.id, "raced", start + 1))),
    );
    expect(results.filter((r) => r === "created")).toHaveLength(1);
    expect(results.filter((r) => r === "replay")).toHaveLength(5);
    expect([await used("D"), await rows("D")]).toEqual([start + 1, startRows + 1]);
  });

  it("six identical concurrent requests with units to spare: still one unit (the unit lives in the insert's savepoint)", async () => {
    // With the unit taken outside that savepoint, every raced replay would keep the unit it
    // took before losing the insert (independent review of this change: usage +6, not +1).
    const start = await used("D");
    const startRows = await rows("D");
    const w = await newWorkflow("D");
    const results = await Promise.all(
      Array.from({ length: 6 }, () => outcome(propose("D", w.id, "raced-spare", start + 10))),
    );
    expect(results.filter((r) => r === "created")).toHaveLength(1);
    expect(results.filter((r) => r === "replay")).toHaveLength(5);
    expect([await used("D"), await rows("D")]).toEqual([start + 1, startRows + 1]);
  });

  it("six concurrent proposals for one post, different keys: one action, one unit", async () => {
    const start = await used("D");
    const startRows = await rows("D");
    const w = await newWorkflow("D");
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        outcome(propose("D", w.id, `post-${String(i)}`, start + 10)),
      ),
    );
    expect(results.filter((r) => r === "created")).toHaveLength(1);
    expect(results.filter((r) => /actions_one_open_per_post/.test(r))).toHaveLength(5);
    expect([await used("D"), await rows("D")]).toEqual([start + 1, startRows + 1]);
  });

  it("without a limit nothing is counted", async () => {
    const before = await used("B");
    expect(await outcome(propose("B", (await newWorkflow("B")).id, "free", undefined))).toBe(
      "created",
    );
    expect(await used("B")).toBe(before);
  });
});
