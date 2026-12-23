// ADR-020 §3.6: the action object carries `undoes`, `undo` and `undone_by` on the single read and
// on the list. A published post that was read back is undone through `proposeUndo` (the database
// path; the route is item 5): the original then names its live undo, the undo names its original,
// and `undone_by` stays null until the undo is VERIFIED (that state's read is in
// packages/db/test/undo-links.pg.test.ts). PGlite, all migrations. Tenants A and B, two sites each.
import { ActionStatusV1 } from "@levyrail/contracts/api";
import {
  actions,
  beginDispatch,
  budgets,
  claimJobs,
  proposeUndo,
  recordDispatchOutcome,
  recordVerification,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { statusOf } from "../src/receipt-json.js";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
  for (const o of [t.A, t.B])
    await t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 10_000_000n });
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const HASH = "c".repeat(64);

/** A managed publish of `o`, approved, dispatched and verified on stored evidence. */
async function published(o: Org, key: string, site: 0 | 1 = 0) {
  const agent = await t.agentKey(o);
  const w = (await (
    await call(t.app, "POST", "/v1/workflows", agent, { site_id: o.sites[site] }, `w-${key}`)
  ).json()) as { workflow_id: string; post_id: string };
  const body = { workflow_id: w.workflow_id, title: "Title", content: "Body" };
  const a = (await (
    await call(
      t.app,
      "POST",
      "/v1/actions",
      agent,
      { ...body, expires_at: new Date(T0.getTime() + HOUR).toISOString() },
      key,
    )
  ).json()) as { action_id: string; snapshot_hash: string };
  const id = a.action_id;
  const decided = await call(t.app, "POST", `/v1/approvals/${id}/decision`, await t.humanKey(o), {
    decision: "approve",
    snapshot_hash: a.snapshot_hash,
  });
  expect(decided.status).toBe(201);
  const claim = async (kind: "dispatch" | "verify", s: number) => {
    const job = (await claimJobs(t.db, at(s), 600, 50, [kind])).find((j) => j.actionId === id);
    if (job === undefined) throw new Error(`no ${kind} job`);
    return job;
  };
  const dj = await claim("dispatch", 1);
  const d = await withOrg(t.db, o.org, (tx) => beginDispatch(tx, t.cms, dj, at(2)));
  if (d.outcome !== "dispatch") throw new Error(`dispatch was ${d.outcome}`);
  const post = { postId: w.post_id, status: "publish", version: "v2", title: "Title", content: "Body" }; // prettier-ignore
  await withOrg(t.db, o.org, (tx) =>
    recordDispatchOutcome(
      tx,
      dj,
      d.attemptNo,
      { kind: "succeeded", post: { ...post, link: "https://a1.example/p/" } },
      at(3),
    ),
  );
  const vj = await claim("verify", 4);
  await withOrg(t.db, o.org, (tx) =>
    recordVerification(
      tx,
      vj,
      [
        {
          check: "rest_readback",
          result: "pass",
          evidence: {
            post_id: w.post_id,
            status: "publish",
            modified_gmt: "2027-03-04T10:00:03",
            content_hash: HASH,
            expected_content_hash: HASH,
            checks: { post_id: true, published: true, content: true },
          },
          checkedAt: at(5),
        },
        {
          check: "public_url",
          result: "pass",
          addressClass: "public",
          evidence: { url: "https://a1.example/p/" },
          checkedAt: at(5),
        },
      ],
      at(5),
    ),
  );
  return id;
}
const undo = (o: Org, id: string) =>
  withOrg(t.db, o.org, (tx) =>
    proposeUndo(
      tx,
      { kind: "agent", orgId: o.org, agentId: o.agent },
      {
        actionId: id,
        idempotencyKey: `undo-${id}`,
        summary: "wrong post",
        expiresAt: new Date(Date.now() + HOUR),
      },
      new Date(),
    ),
  );
const one = async (key: string, id: string) => {
  const r = await call(t.app, "GET", `/v1/actions/${id}`, key);
  expect(r.status).toBe(200);
  return ActionStatusV1.parse(await r.json());
};
const list = async (key: string) => {
  const r = await call(t.app, "GET", "/v1/actions?limit=100", key);
  expect(r.status).toBe(200);
  return ((await r.json()) as { data: ActionStatusV1[] }).data;
};
const links = (s: ActionStatusV1) => [s.undoes, s.undo, s.undone_by];

describe("the undo fields of the action object (ADR-020 §3.6)", () => {
  it("present and null on an action with no undo, on the single read and the list, in each org", async () => {
    for (const o of [t.A, t.B]) {
      const id = await published(o, "p");
      const key = await t.agentKey(o);
      const s = await one(key, id);
      expect(["undoes", "undo", "undone_by"].every((k) => k in s)).toBe(true);
      expect(links(s)).toEqual([null, null, null]);
      expect((await list(key)).map(links)).toEqual([[null, null, null]]);
    }
  });

  it("an undo: the original names it, it names the original; per org; undone_by waits for VERIFIED", async () => {
    const oA = await published(t.A, "p");
    const oB = await published(t.B, "p");
    const uA = await undo(t.A, oA);
    expect(uA.created).toBe(true);
    for (const key of [await t.agentKey(t.A), await t.humanKey(t.A)]) {
      expect(links(await one(key, oA))).toEqual([null, uA.actionId, null]);
      expect(links(await one(key, uA.actionId))).toEqual([oA, null, null]);
      const byId = new Map((await list(key)).map((s) => [s.action_id, links(s)]));
      expect(byId.get(oA)).toEqual([null, uA.actionId, null]);
      expect(byId.get(uA.actionId)).toEqual([oA, null, null]);
    }
    // B's original has no undo; B's key never reaches A's rows.
    const keyB = await t.agentKey(t.B);
    expect(links(await one(keyB, oB))).toEqual([null, null, null]);
    expect((await call(t.app, "GET", `/v1/actions/${uA.actionId}`, keyB)).status).toBe(404);
    expect((await list(keyB)).map((s) => s.action_id)).toEqual([oB]);
  });

  it("statusOf: undone_by is the link's, and the contract refuses an undo with an undo of its own", async () => {
    const id = await published(t.A, "p");
    const [row] = await t.db.select().from(actions).where(eq(actions.id, id));
    if (row === undefined) throw new Error("no row");
    const u = "01900000-0000-7000-8000-0000000000aa";
    expect(links(statusOf(row, { undo: u, undoneBy: u }))).toEqual([null, u, u]);
    expect(links(statusOf(row, { undo: u, undoneBy: null }))).toEqual([null, u, null]);
    expect(() => statusOf({ ...row, undoesActionId: id }, { undo: u, undoneBy: null })).toThrow(
      /does not match its contract/,
    );
  });

  it("undone_by through the routes once the undo is VERIFIED, on the second site of each org", async () => {
    const pair = async (o: Org) => {
      const id = await published(o, "p2", 1);
      return { o: id, u: (await undo(o, id)).actionId };
    };
    const a = await pair(t.A);
    const b = await pair(t.B);
    // Only A's undo reaches VERIFIED (its read path is the worker's; the state is what counts here).
    await t.db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx
        .update(actions)
        .set({
          authorizationStatus: "AUTHORIZED",
          executionStatus: "SUCCEEDED",
          verificationStatus: "VERIFIED",
          evidenceLevel: "verified",
        })
        .where(eq(actions.id, a.u));
    });
    const keyA = await t.agentKey(t.A);
    expect(links(await one(keyA, a.o))).toEqual([null, a.u, a.u]);
    const byId = new Map((await list(keyA)).map((s) => [s.action_id, links(s)]));
    expect(byId.get(a.o)).toEqual([null, a.u, a.u]);
    const keyB = await t.agentKey(t.B);
    expect(links(await one(keyB, b.o))).toEqual([null, b.u, null]);
    expect(new Map((await list(keyB)).map((s) => [s.action_id, links(s)])).get(b.o)).toEqual([
      null,
      b.u,
      null,
    ]);
  });

  it("the rows and their undo links are read in one repeatable-read snapshot", async () => {
    const id = await published(t.A, "p");
    const key = await t.agentKey(t.A);
    const spy = vi.spyOn(t.db, "transaction");
    try {
      await one(key, id);
      await list(key);
      const modes = spy.mock.calls.map(
        (c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel,
      );
      expect(modes.length).toBeGreaterThanOrEqual(2);
      expect(modes.every((m) => m === "repeatable read")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
