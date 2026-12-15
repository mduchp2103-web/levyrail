// LEV-002a: tables, triggers and the action state machine (migration 0013). PGlite = owner.
import type { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  apiKeys,
  approvals,
  jobs,
  publishAttempts,
  users,
  verificationResults,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  failure,
  hex,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { first, freshPglite } from "./pglite.js";

let client: PGlite;
let db: Db;
let A: Tenant;
beforeEach(async () => {
  ({ client, db } = await freshPglite());
  A = await tenant(db, "A");
});

const state = async (id: string) => {
  const [a] = await db.select().from(actions).where(eq(actions.id, id));
  return [
    a?.authorizationStatus,
    a?.executionStatus,
    a?.verificationStatus,
    a?.closedAt === null ? "open" : "closed",
  ];
};

describe("drafts and workflows", () => {
  it("each draft goes to one workflow; an empty pool gives no draft", async () => {
    const w1 = await workflow(db, A, "k1");
    const w2 = await workflow(db, A, "k2");
    expect(w1.draft).not.toBe(w2.draft);
    await expect(workflow(db, A, "k3")).rejects.toThrow(/no free draft/);
    expect(await failure(client.query("update cms_drafts set post_id = '999'"))).toMatch(
      /only allowed change is an assignment/,
    );
  });

  it("(org, agent, idempotency_key) is unique for workflows and actions", async () => {
    const C = await tenant(db, "C", 3);
    await workflow(db, C, "same");
    expect(await failure(workflow(db, C, "same"))).toMatch(
      /workflows_org_id_agent_id_idempotency_key_key/,
    );
    const w = await workflow(db, C, "other");
    await action(db, C, w, "act");
    expect(await failure(action(db, C, w, "act"))).toMatch(
      /actions_org_id_agent_id_idempotency_key_key/,
    );
  });
});

describe("action state machine", () => {
  it("approve → queue → dispatch → unknown → succeeded; closed only when concluded", async () => {
    const a = await action(db, A, await workflow(db, A, "w"), "a");
    expect(await state(a.id)).toEqual(["PENDING", "NOT_STARTED", "NOT_CHECKED", "open"]);
    await authorize(db, A, a);
    await queue(db, A, a);
    await move(db, A.org, a.id, "execution", "QUEUED", "DISPATCHING");
    await move(db, A.org, a.id, "execution", "DISPATCHING", "UNKNOWN");
    expect(await state(a.id)).toEqual(["AUTHORIZED", "UNKNOWN", "NOT_CHECKED", "open"]);
    // Since migration 0014 only reconciliation concludes UNKNOWN → SUCCEEDED (ADR-001c §1);
    // this lifecycle step is therefore a reconcile event (Codex review of #92).
    await db.insert(actionEvents).values({
      orgId: A.org,
      actionId: a.id,
      axis: "execution",
      fromStatus: "UNKNOWN",
      toStatus: "SUCCEEDED",
      actorKind: "system",
      source: "reconcile",
      reason: "reconciled_published",
      occurredAt: T0,
    });
    expect((await state(a.id))[3]).toBe("closed");
    // After closing, only verification may follow — and only with its stored evidence
    // (migration 0015; "Approved test change" by Codex on #110).
    expect(await failure(move(db, A.org, a.id, "verification", "NOT_CHECKED", "VERIFIED"))).toMatch(
      /verification event without its evidence rows/,
    );
    const [verify] = await db
      .insert(jobs)
      .values({ orgId: A.org, kind: "verify", actionId: a.id, runAfter: T0 })
      .returning();
    const results = await db
      .insert(verificationResults)
      .values(
        (["rest_readback", "public_url"] as const).map((check) => ({
          orgId: A.org,
          actionId: a.id,
          jobId: verify?.id ?? null,
          check,
          result: "pass",
          addressClass: check === "public_url" ? "public" : null,
          evidence: {},
          checkedAt: T0,
        })),
      )
      .returning();
    await db.insert(actionEvents).values({
      orgId: A.org,
      actionId: a.id,
      axis: "verification",
      fromStatus: "NOT_CHECKED",
      toStatus: "VERIFIED",
      actorKind: "system",
      source: "verifier",
      data: { results: results.map((r) => r.id) },
      occurredAt: T0,
    });
    expect(await state(a.id)).toEqual(["AUTHORIZED", "SUCCEEDED", "VERIFIED", "closed"]);
    expect(
      await failure(move(db, A.org, a.id, "authorization", "AUTHORIZED", "CANCELLED")),
    ).toMatch(/closed/);
    const seqs = (await db.select().from(actionEvents)).map((e) => e.seq);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it.each([
    ["authorization", "PENDING", "INVALIDATED"],
    ["execution", "NOT_STARTED", "DISPATCHING"],
    ["execution", "NOT_STARTED", "QUEUED"],
    ["verification", "NOT_CHECKED", "NOT_CHECKED"],
  ])("refuses %s %s → %s from a new action", async (axis, from, to) => {
    const a = await action(db, A, await workflow(db, A, "w"), "a");
    expect(await failure(move(db, A.org, a.id, axis, from, to))).toMatch(/is not allowed/);
  });

  it("a stale from_status loses (the race guard)", async () => {
    const a = await action(db, A, await workflow(db, A, "w"), "a");
    await move(db, A.org, a.id, "authorization", "PENDING", "CANCELLED");
    expect(await failure(move(db, A.org, a.id, "authorization", "PENDING", "AUTHORIZED"))).toMatch(
      /is CANCELLED, not PENDING/,
    );
  });

  it("ending before dispatch closes the action with execution NOT_STARTED", async () => {
    const a = await action(db, A, await workflow(db, A, "w"), "a");
    await authorize(db, A, a);
    await queue(db, A, a);
    await move(db, A.org, a.id, "execution", "QUEUED", "NOT_STARTED");
    await move(db, A.org, a.id, "authorization", "AUTHORIZED", "INVALIDATED");
    expect(await state(a.id)).toEqual(["INVALIDATED", "NOT_STARTED", "NOT_CHECKED", "closed"]);
  });

  it("actions cannot be updated directly, even by the owner", async () => {
    const a = await action(db, A, await workflow(db, A, "w"), "a");
    expect(
      await failure(
        client.query(`update actions set authorization_status = 'AUTHORIZED' where id = '${a.id}'`),
      ),
    ).toMatch(/only through action_events/);
    expect(await failure(client.query("delete from actions"))).toMatch(
      /only through action_events/,
    );
  });

  it("one open publish action per site/post", async () => {
    const w = await workflow(db, A, "w");
    await action(db, A, w, "a1");
    expect(await failure(action(db, A, w, "a2"))).toMatch(/actions_one_open_per_post/);
  });
});

describe("approvals and attempts", () => {
  it("one decision per action, on the action's snapshot, while PENDING", async () => {
    const a = await action(db, A, await workflow(db, A, "w"), "a", "content");
    const row = {
      orgId: A.org,
      actionId: a.id,
      decision: "approve",
      approverUserId: A.user,
      decidedAt: T0,
    };
    expect(
      await failure(db.insert(approvals).values({ ...row, snapshotHash: hex("other") })),
    ).toMatch(/another snapshot/);
    await db.insert(approvals).values({ ...row, snapshotHash: hex("content") });
    expect(
      await failure(db.insert(approvals).values({ ...row, snapshotHash: hex("content") })),
    ).toMatch(/approvals_action_id_unique|already|unique/);
  });

  it("an attempt only while DISPATCHING, one per dispatch", async () => {
    const w = await workflow(db, A, "w");
    const a = await action(db, A, w, "a");
    const attempt = (n: number) =>
      db.insert(publishAttempts).values({
        orgId: A.org,
        actionId: a.id,
        attemptNo: n,
        siteId: A.site,
        postId: w.postId,
        snapshotHash: a.snapshotHash,
        startedAt: T0,
      });
    expect(await failure(attempt(1))).toMatch(/not DISPATCHING/);
    await authorize(db, A, a);
    await queue(db, A, a);
    await move(db, A.org, a.id, "execution", "QUEUED", "DISPATCHING");
    await attempt(1);
    expect(await failure(attempt(2))).toMatch(/already has an attempt for this dispatch/);
  });
});

describe("jobs", () => {
  const claim = async (now: Date, lease = 60) => {
    const r: unknown = await db.execute(
      sql`select * from claim_jobs(10, ${now.toISOString()}::timestamptz, ${lease})`,
    );
    return (
      r as { rows: { job_id: string; kind: string; action_id: string; claim_token: string }[] }
    ).rows;
  };

  const sec = (n: number) => new Date(T0.getTime() + n * 1000);

  it("expired dispatch lease, no attempt yet: dispatched again with a new token, still QUEUED", async () => {
    // assert_job_claim only sees jobs of the org in app.org_id (as withOrg sets it).
    await db.execute(sql`select set_config('app.org_id', ${A.org}, false)`);
    const a = await action(db, A, await workflow(db, A, "w"), "a");
    await authorize(db, A, a);
    await queue(db, A, a);
    const [first] = await claim(T0);
    expect(await claim(sec(30))).toEqual([]); // lease still held
    const [again] = await claim(sec(61));
    expect([again?.kind, again?.job_id]).toEqual(["dispatch", first?.job_id]);
    expect(again?.claim_token).not.toBe(first?.claim_token);
    expect((await state(a.id))[1]).toBe("QUEUED");
    // The old token is fenced off.
    expect(
      await failure(
        db.execute(
          sql`select assert_job_claim(${first?.job_id ?? ""}::uuid, ${first?.claim_token ?? ""}::uuid, 'dispatch', ${a.id}::uuid, ${A.org}::uuid, ${sec(62).toISOString()}::timestamptz)`,
        ),
      ),
    ).toMatch(/not a live dispatch claim/);
    expect(
      await failure(
        db.execute(
          sql`select assert_job_claim(${again?.job_id ?? ""}::uuid, ${again?.claim_token ?? ""}::uuid, 'dispatch', ${a.id}::uuid, ${A.org}::uuid, ${sec(62).toISOString()}::timestamptz)`,
        ),
      ),
    ).toBe("succeeded");
  });

  it("expired dispatch lease with an attempt: reconcile job and execution UNKNOWN (lease_expired)", async () => {
    const w = await workflow(db, A, "w");
    const a = await action(db, A, w, "a");
    await authorize(db, A, a);
    await queue(db, A, a);
    await claim(T0);
    await move(db, A.org, a.id, "execution", "QUEUED", "DISPATCHING");
    await db.insert(publishAttempts).values({
      orgId: A.org,
      actionId: a.id,
      attemptNo: 1,
      siteId: A.site,
      postId: w.postId,
      snapshotHash: a.snapshotHash,
      startedAt: T0,
    });
    const [next] = await claim(sec(61));
    expect(next?.kind).toBe("reconcile");
    expect((await state(a.id))[1]).toBe("UNKNOWN");
    const [ev] = (await db.select().from(actionEvents)).filter((e) => e.toStatus === "UNKNOWN");
    expect(ev?.reason).toBe("lease_expired");
    expect(
      (await db.select().from(jobs))
        .filter((j) => j.kind !== "receipt_sign" && j.kind !== "receipt_resign")
        .map((j) => `${j.kind}:${j.status}`)
        .sort(),
    ).toEqual(["dispatch:cancelled", "reconcile:claimed"]);
    expect(await failure(client.query("update jobs set status = 'queued'"))).toMatch(
      /only through claim_jobs/,
    );
  });

  it("AUTHORIZED or QUEUED without evidence cannot commit", async () => {
    const a = await action(db, A, await workflow(db, A, "w"), "a");
    expect(await failure(move(db, A.org, a.id, "authorization", "PENDING", "AUTHORIZED"))).toMatch(
      /AUTHORIZED without an approve decision/,
    );
    await authorize(db, A, a);
    expect(await failure(move(db, A.org, a.id, "execution", "NOT_STARTED", "QUEUED"))).toMatch(
      /QUEUED without a runnable dispatch job/,
    );
    // A dispatch job cancelled in the same transaction does not count (Codex, #58).
    await db.execute(sql`select set_config('app.org_id', ${A.org}, false)`);
    expect(
      await failure(
        db.transaction(async (tx) => {
          const [j] = await tx
            .insert(jobs)
            .values({ orgId: A.org, kind: "dispatch", actionId: a.id, runAfter: T0 })
            .returning();
          await tx.execute(sql`select finish_job(${j?.id ?? ""}::uuid, 'cancelled', null)`);
          await move(tx, A.org, a.id, "execution", "NOT_STARTED", "QUEUED");
        }),
      ),
    ).toMatch(/QUEUED without a runnable dispatch job/);
  });

  it("a dispatch job cannot end while its action is still QUEUED or DISPATCHING", async () => {
    // Codex, #58 at 9c9b411: finish_job inserts no action event, so the event check alone
    // let a committed QUEUED action lose its only runnable dispatch.
    await db.execute(sql`select set_config('app.org_id', ${A.org}, false)`);
    const a = await action(db, A, await workflow(db, A, "w"), "a");
    await authorize(db, A, a);
    await queue(db, A, a);
    const [c] = await claim(T0);
    const finish = (status: string) =>
      db.execute(
        sql`select finish_job(${c?.job_id ?? ""}::uuid, ${status}, ${c?.claim_token ?? ""}::uuid)`,
      );
    expect(await failure(finish("cancelled"))).toMatch(
      /(QUEUED|DISPATCHING) without a runnable dispatch job/,
    );
    expect(await failure(finish("done"))).toMatch(
      /(QUEUED|DISPATCHING) without a runnable dispatch job/,
    );
    await move(db, A.org, a.id, "execution", "QUEUED", "DISPATCHING");
    expect(await failure(finish("cancelled"))).toMatch(
      /(QUEUED|DISPATCHING) without a runnable dispatch job/,
    );
    expect((await db.select().from(jobs)).map((j) => j.status)).toEqual(["claimed"]);
    // Once the outcome is recorded in the same transaction, the job may end.
    expect(
      await failure(
        db.transaction(async (tx) => {
          await move(tx, A.org, a.id, "execution", "DISPATCHING", "FAILED");
          await tx.execute(
            sql`select finish_job(${c?.job_id ?? ""}::uuid, 'done', ${c?.claim_token ?? ""}::uuid)`,
          );
        }),
      ),
    ).toBe("succeeded");
  });

  it("a live claim of one action cannot be asserted for another action", async () => {
    await db.execute(sql`select set_config('app.org_id', ${A.org}, false)`);
    const a1 = await action(db, A, await workflow(db, A, "w1"), "a1");
    const a2 = await action(db, A, await workflow(db, A, "w2"), "a2");
    for (const a of [a1, a2]) {
      await authorize(db, A, a);
      await queue(db, A, a);
    }
    const claims = await claim(T0);
    const c1 = claims.find((c) => c.action_id === a1.id);
    const assertFor = (actionId: string) =>
      db.execute(
        sql`select assert_job_claim(${c1?.job_id ?? ""}::uuid, ${c1?.claim_token ?? ""}::uuid, 'dispatch', ${actionId}::uuid, ${A.org}::uuid, ${sec(1).toISOString()}::timestamptz)`,
      );
    expect(await failure(assertFor(a2.id))).toMatch(/not a live dispatch claim/);
    expect(await failure(assertFor(a1.id))).toBe("succeeded");
  });
});

describe("api keys", () => {
  it("a key has at most one principal; approvals:decide needs a user", async () => {
    const base = { orgId: A.org, secretHash: hex("s"), createdAt: T0 };
    expect(
      await failure(
        db.insert(apiKeys).values({
          ...base,
          prefix: "lr_test_aaaaaaaa",
          scopes: ["approvals:decide"],
          agentId: A.agent,
        }),
      ),
    ).toMatch(/api_keys_decide_needs_user/);
    expect(
      await failure(
        db.insert(apiKeys).values({
          ...base,
          prefix: "lr_test_bbbbbbbb",
          scopes: ["actions:read"],
          agentId: A.agent,
          userId: A.user,
        }),
      ),
    ).toMatch(/api_keys_one_principal/);
    await db.insert(apiKeys).values({
      ...base,
      prefix: "lr_test_cccccccc",
      scopes: ["approvals:decide"],
      userId: A.user,
    });
  });

  it("references stay inside the tenant; an agency user may not approve for its client", async () => {
    const agency = await createOrg(db, "Agency", "platform");
    const client2 = await createOrg(db, "Client", "seller", agency);
    const B = await tenant(db, "B", 1, client2);
    const w = await workflow(db, A, "w");
    expect(
      await failure(
        db.insert(actions).values({
          ...(await action(db, A, w, "x")),
          id: undefined as never,
          idempotencyKey: "y",
          agentId: B.agent,
        }),
      ),
    ).toMatch(/cross-tenant reference: agent_id/);
    const uid = first(
      await db.insert(users).values({ orgId: agency, displayName: "Agency approver" }).returning(),
    ).id;
    const wb = await workflow(db, B, "wb");
    const ab = await action(db, B, wb, "ab", "c");
    expect(
      await failure(
        db.insert(approvals).values({
          orgId: B.org,
          actionId: ab.id,
          decision: "approve",
          approverUserId: uid,
          snapshotHash: hex("c"),
          decidedAt: T0,
        }),
      ),
    ).toMatch(/cross-tenant reference: approver_user_id/);
  });
});
