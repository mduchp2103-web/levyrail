// FAILURE 1: an action executed twice. Real Postgres, two tenants, two sites (WordPress fake
// counts every applied write per site).
import { approvals, claimJobs, jobs } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { runDispatch, runReconcile } from "../../apps/worker/src/index.js";
import { useApiFixture } from "./api-fixture.js";
import { describePg } from "../adversarial/fixture.js";
import { useWorkerFixture } from "../adversarial/worker-fixture.js";

describePg("double execution — managed mode, approval to job", () => {
  const get = useApiFixture();

  it("eight concurrent approvals of one action record one approval and one dispatch job", async () => {
    const f = get();
    const a = await f.prepare("A");
    const b = await f.prepare("B");
    const replies = await Promise.all(
      Array.from({ length: 8 }, () =>
        Promise.resolve(f.decide(f.keys.humanA, a.action_id, a.snapshot_hash)),
      ),
    );
    // api-spec §2.6: one 201 (recorded), every other answer a 200 replay of the same body.
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
    const bodies = await Promise.all(replies.map((r) => r.text()));
    expect(new Set(bodies).size).toBe(1);
    const approved = await f.pg.admin.select().from(approvals);
    expect(approved.map((row) => row.actionId)).toEqual([a.action_id]);
    const queued = await f.pg.admin.select().from(jobs);
    expect(queued.map((row) => [row.actionId, row.kind])).toEqual([[a.action_id, "dispatch"]]);
    expect(queued.some((row) => row.actionId === b.action_id)).toBe(false);
  });
});

describePg("double execution — managed mode, job to CMS write", () => {
  const get = useWorkerFixture();

  it("two workers claiming and running at once write each site exactly once", async () => {
    const f = get();
    const a = await f.prepared("A");
    const b = await f.prepared("B");
    const claims = await Promise.all([
      claimJobs(f.deps.db, f.deps.now(), 60, 10),
      claimJobs(f.deps.db, f.deps.now(), 60, 10),
    ]);
    const claimed = claims.flat();
    expect(claimed.map((job) => job.actionId).sort()).toEqual([a, b].sort());
    // Each worker also runs the job the other one claimed (a duplicated delivery).
    const runs = await Promise.all([...claimed, ...claimed].map((job) => runDispatch(f.deps, job)));
    expect(runs.filter((run) => run === "published")).toHaveLength(2);
    expect(f.writes()).toEqual([1, 1]);
    for (const [side, id] of [
      ["A", a],
      ["B", b],
    ] as const) {
      const rows = await f.rows(side, id);
      expect(rows.status).toBe("SUCCEEDED");
      expect(rows.attempts).toHaveLength(1);
    }
  });

  it("UNKNOWN after a lost response: dispatching the old job again never sends a second write", async () => {
    const f = get();
    const b = await f.prepared("B");
    expect(await runDispatch(f.deps, await f.claim(b))).toBe("published");
    const a = await f.prepared("A");
    const dispatch = await f.claim(a);
    f.drop();
    expect(await runDispatch(f.deps, dispatch)).toBe("unknown");
    expect(f.writes()).toEqual([1, 1]);
    // The same delivery again, and again after the lease ran out.
    expect(await runDispatch(f.deps, dispatch)).not.toBe("published");
    f.setTime(61);
    expect(await runDispatch(f.deps, dispatch)).not.toBe("published");
    expect(f.writes()).toEqual([1, 1]);
    const next = await f.claim(a);
    expect(next.kind).toBe("reconcile");
    expect(await runReconcile(f.deps, next)).toBe("succeeded");
    expect(f.writes()).toEqual([1, 1]);
    expect((await f.rows("A", a)).attempts).toHaveLength(1);
  });
});

describe("double execution — delegated mode (LEV-012, ADR-006 to ADR-008)", () => {
  it.todo("an execution token that was already used is refused; the first result stands");
  it.todo("concurrent token requests for one approved action grant exactly one token");
  it.todo(
    "after an UNKNOWN result, a new token request is refused until reconciliation or an operator decision",
  );
  it.todo("a result reported twice for one token is recorded once (same response on replay)");
});
