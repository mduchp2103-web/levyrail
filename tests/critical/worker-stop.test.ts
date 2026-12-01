// C4 adversarial cases for the worker heartbeat (PR #223, LEV-005 §1.6). The loop promises "no
// new claim after the stop signal", and the heartbeat now runs just before each claim. Here two
// tenants each have a real dispatch job waiting; the signal arrives while the heartbeat is in
// flight (finishing, failing, or never returning). The job rows must stay unclaimed, and both
// must still be claimable afterwards. Real PostgreSQL 17.
import { claimJobs, type Db } from "@levyrail/db";
import { expect, it } from "vitest";
import { runLoop, type WorkerDeps } from "../../apps/worker/src/index.js";
import { describePg } from "../../packages/db/test/pg.js";
import { at } from "../adversarial/fixture.js";
import { useApiFixture } from "./api-fixture.js";

const settings = { leaseSeconds: 60, pollMs: 1000, batch: 10 };

describePg("worker stop signal during the heartbeat — C4 adversarial cases", () => {
  const fixture = useApiFixture();

  /** Both tenants get an approved action, so each has one dispatch job queued. */
  async function queued() {
    const f = fixture();
    for (const side of ["A", "B"] as const) {
      const p = await f.prepare(side);
      const r = await f.decide(
        side === "A" ? f.keys.humanA : f.keys.humanB,
        p.action_id,
        p.snapshot_hash,
      );
      expect(r.status).toBe(201);
    }
    const jobs = async () =>
      (
        await f.pg.adminPool.query<{ org_id: string; status: string; claim_token: string | null }>(
          "select org_id, status, claim_token::text from jobs where kind = 'dispatch' order by org_id",
        )
      ).rows;
    const before = await jobs();
    expect(before.map((j) => j.status)).toEqual(["queued", "queued"]);
    return { f, jobs };
  }

  const loop = (db: Db, write: () => Promise<void>, stop: AbortController) =>
    runLoop(
      { db, now: () => at(1), jobBudgetMs: 1_000 } as unknown as WorkerDeps,
      { ...settings, heartbeat: { workerId: "c4-worker", releaseSha: "dev", write } },
      stop.signal,
      () => Promise.resolve(),
    );

  for (const [name, write] of [
    [
      "the heartbeat completes",
      (stop: AbortController) => () => {
        stop.abort();
        return Promise.resolve();
      },
    ],
    [
      "the heartbeat fails",
      (stop: AbortController) => () => {
        stop.abort();
        return Promise.reject(new Error("database gone"));
      },
    ],
    [
      "the heartbeat never returns",
      (stop: AbortController) => () => {
        stop.abort();
        return new Promise<void>(() => undefined);
      },
    ],
  ] as const) {
    it(`SIGTERM while ${name}: no job is claimed, and both stay claimable`, async () => {
      const { f, jobs } = await queued();
      const stop = new AbortController();
      const started = Date.now();
      const result = await loop(f.pg.app, write(stop), stop);
      expect(result.jobs).toBe(0);
      expect(Date.now() - started).toBeLessThan(1_500);
      expect((await jobs()).map((j) => [j.status, j.claim_token])).toEqual([
        ["queued", null],
        ["queued", null],
      ]);
      const claimed = await claimJobs(f.pg.app, at(2), 30, 10);
      expect(claimed.filter((j) => j.kind === "dispatch")).toHaveLength(2);
    }, 60_000);
  }
});
