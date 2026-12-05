// C4 adversarial cases for migration 0024 (LEV-012 S1, PR #183; ADR-006 §2.7, ADR-007 §2.1/§2.8).
// A generic action is never queued by the managed routes. None of the four
// failures may open through it: only its own agent and its org's people read it
// (docs/lev-012/spec-generic-read.md), it can never be queued or written, and the states it can reach carry no evidence it did not earn. Real Postgres, two
// tenants, two sites.
import { createHash, randomUUID } from "node:crypto";
import {
  actionAgents,
  actionEvents,
  actions,
  approvals,
  jobs,
  publishAttempts,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { expect, it } from "vitest";
import { at, describePg } from "../adversarial/fixture.js";
import { missingId, useApiFixture } from "./api-fixture.js";

type F = ReturnType<ReturnType<typeof useApiFixture>>;
const hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** A generic delegated action of tenant `side`, written as the app role. */
async function generic(f: F, side: "A" | "B", over: Record<string, unknown> = {}) {
  const t = side === "A" ? f.A : f.B;
  const key = randomUUID();
  const [row] = await withOrg(f.pg.app, t.org, (tx) =>
    tx
      .insert(actions)
      .values({
        orgId: t.org,
        type: "http.request",
        agentId: t.agent,
        idempotencyKey: key,
        fingerprint: hex(key),
        targetKind: "generic",
        executionMode: "delegated",
        snapshotSchema: "levyrail.action.v1",
        snapshotHash: hex(`snap:${key}`),
        expiresAt: at(3600),
        ...over,
      })
      .returning(),
  );
  if (row === undefined) throw new Error("generic action missing");
  return row;
}

const rowOf = async (f: F, id: string) =>
  (await f.pg.admin.select().from(actions)).find((r) => r.id === id);

const get = (f: F, bearer: string, path: string) =>
  Promise.resolve(f.app.request(path, { headers: { Authorization: `Bearer ${bearer}` } }));

describePg("generic actions (0024) — read by their owner only, never queued", () => {
  const fixture = useApiFixture();

  it("its own agent reads status and receipt; another agent of the org gets the generic 404 of a missing id", async () => {
    const f = fixture();
    const g = await generic(f, "A");
    const scopes = ["actions:read", "receipts:read"] as const;
    const readKey = await f.key(f.A.org, scopes, { agentId: f.A.agent });
    const [second] = (await f.pg.admin.select().from(actionAgents)).filter(
      (a) => a.orgId === f.A.org && a.id !== f.A.agent,
    );
    if (second === undefined) throw new Error("second agent missing");
    const otherKey = await f.key(f.A.org, scopes, { agentId: second.id });
    for (const path of ["/v1/actions/{id}", "/v1/actions/{id}/receipt"]) {
      const mine = await get(f, readKey, path.replace("{id}", g.id));
      expect(mine.status, path).toBe(200);
      expect(await mine.json(), path).toMatchObject({ action_id: g.id });
      const absent = await get(f, otherKey, path.replace("{id}", missingId));
      expect(absent.status, path).toBe(404);
      for (const id of [g.id, "not-a-uuid"]) {
        const hidden = await get(f, otherKey, path.replace("{id}", id));
        expect(hidden.status, `${path} ${id}`).toBe(404);
        expect(await hidden.text(), `${path} ${id}`).toBe(await absent.clone().text());
      }
    }
  });

  it("a human approval of a delegated action authorises it and queues nothing", async () => {
    const f = fixture();
    const g = await generic(f, "A");
    const r = await f.decide(f.keys.humanA, g.id, g.snapshotHash);
    expect(r.status).toBe(201);
    const stored = await f.pg.admin.select().from(approvals);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      actionId: g.id,
      snapshotHash: g.snapshotHash,
      approverUserId: f.A.user,
      decision: "approve",
    });
    expect(await f.pg.admin.select().from(jobs)).toEqual([]);
    const events = await f.pg.admin.select().from(actionEvents);
    expect(events.filter((e) => e.actionId === g.id && e.axis === "execution")).toEqual([]);
    const row = await rowOf(f, g.id);
    expect(row).toMatchObject({
      authorizationStatus: "AUTHORIZED",
      executionStatus: "NOT_STARTED",
    });
  });

  it("tenant B's keys get the 404 of a missing id for A's generic action, on every route", async () => {
    const f = fixture();
    const g = await generic(f, "A");
    const bRead = await f.key(f.B.org, ["actions:read", "receipts:read"], { agentId: f.B.agent });
    const pairs = [
      [await get(f, bRead, `/v1/actions/${g.id}`), await get(f, bRead, `/v1/actions/${missingId}`)],
      [await f.cancel(f.keys.agentB, g.id), await f.cancel(f.keys.agentB, missingId)],
      [
        await f.decide(f.keys.humanB, g.id, g.snapshotHash),
        await f.decide(f.keys.humanB, missingId, g.snapshotHash),
      ],
    ] as const;
    for (const [foreign, absent] of pairs) {
      expect(foreign.status).toBe(404);
      expect(await foreign.text()).toBe(await absent.text());
    }
  });
});

describePg("generic actions (0024) — nothing executes, nothing is forged", () => {
  const fixture = useApiFixture();

  it("cannot be queued, dispatched or given an attempt, even with an approval and a job", async () => {
    const f = fixture();
    const g = await generic(f, "A");
    const run = (fn: Parameters<typeof withOrg>[2]) => withOrg(f.pg.app, f.A.org, fn);
    // An approval on the right hash and AUTHORIZED commit (the managed rule of 0013) ...
    await run(async (tx) => {
      await tx.insert(approvals).values({
        orgId: f.A.org,
        actionId: g.id,
        approverUserId: f.A.user,
        decision: "approve",
        snapshotHash: g.snapshotHash,
        decidedAt: at(1),
      });
      await tx.insert(actionEvents).values({
        orgId: f.A.org,
        actionId: g.id,
        axis: "authorization",
        fromStatus: "PENDING",
        toStatus: "AUTHORIZED",
        actorKind: "user",
        actorId: f.A.user,
        source: "approval",
        occurredAt: at(1),
      });
    });
    // ... but no path leads to QUEUED or DISPATCHING, with or without a dispatch job.
    for (const [from, to] of [
      ["NOT_STARTED", "QUEUED"],
      ["NOT_STARTED", "DISPATCHING"],
    ] as const)
      await expect(
        run(async (tx) => {
          await tx
            .insert(jobs)
            .values({ orgId: f.A.org, kind: "dispatch", actionId: g.id, runAfter: at(1) });
          await tx.insert(actionEvents).values({
            orgId: f.A.org,
            actionId: g.id,
            axis: "execution",
            fromStatus: from,
            toStatus: to,
            actorKind: "system",
            source: "dispatch",
            occurredAt: at(1),
          });
        }),
      ).rejects.toThrow();
    await expect(
      run((tx) =>
        tx.insert(publishAttempts).values({
          orgId: f.A.org,
          actionId: g.id,
          attemptNo: 1,
          siteId: f.A.site,
          postId: "100",
          snapshotHash: g.snapshotHash,
          startedAt: at(1),
        }),
      ),
    ).rejects.toThrow();
    const row = await rowOf(f, g.id);
    expect(row).toMatchObject({ executionStatus: "NOT_STARTED", evidenceLevel: null });
    expect(await f.pg.admin.select().from(publishAttempts)).toEqual([]);
  });

  it("cannot be written with an evidence level, a site, or another tenant's workflow", async () => {
    const f = fixture();
    const a = await f.prepare("A");
    for (const over of [
      { evidenceLevel: "verified" },
      { evidenceLevel: "self_reported" },
      { siteId: f.A.site },
      { siteId: f.B.site },
      { postId: "100" },
      { executionMode: "managed", targetKind: "cms_post" },
    ])
      await expect(generic(f, "A", over), JSON.stringify(over)).rejects.toThrow();
    // Another tenant's workflow: refused as a cross-tenant reference.
    await expect(generic(f, "B", { workflowId: a.workflow_id })).rejects.toThrow();
    const rows = await f.pg.admin.select().from(actions);
    expect(rows.filter((r) => r.targetKind === "generic")).toEqual([]);
  });

  it("issue #193: an action that never executed never reaches VERIFIED or a verified evidence level", async () => {
    const f = fixture();
    const g = await generic(f, "A");
    const pending = await f.prepare("B");
    for (const [org, id] of [
      [f.A.org, g.id],
      [f.B.org, pending.action_id],
    ] as const) {
      const outcome = await withOrg(f.pg.app, org, async (tx) => {
        const [job] = await tx
          .insert(jobs)
          .values({ orgId: org, kind: "verify", actionId: id, runAfter: at(1) })
          .returning({ id: jobs.id });
        const rows = await tx
          .insert(verificationResults)
          .values(
            (["rest_readback", "public_url"] as const).map((check) => ({
              orgId: org,
              actionId: id,
              jobId: job?.id ?? "",
              check,
              result: "pass",
              addressClass: check === "public_url" ? "public" : null,
              evidence: { forged: true },
              checkedAt: at(1),
            })),
          )
          .returning({ id: verificationResults.id });
        await tx.insert(actionEvents).values({
          orgId: org,
          actionId: id,
          axis: "verification",
          fromStatus: "NOT_CHECKED",
          toStatus: "VERIFIED",
          actorKind: "system",
          source: "verifier",
          data: { results: rows.map((r) => r.id) },
          occurredAt: at(1),
        });
      }).then(
        () => "committed",
        () => "refused",
      );
      const row = await rowOf(f, id);
      expect([outcome, row?.executionStatus, row?.verificationStatus, row?.evidenceLevel]).toEqual([
        "refused",
        "NOT_STARTED",
        "NOT_CHECKED",
        null,
      ]);
    }
  });
});
