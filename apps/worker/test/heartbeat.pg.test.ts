// REAL POSTGRES: the worker writes its heartbeat on every poll (issue #192, LEV-005 §1.6).
// worker_heartbeats holds no tenant data, so the two-tenant rule does not apply to this file.
import { type Db, latestWorkerHeartbeat, workerHeartbeat } from "@levyrail/db";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { type HeartbeatSettings, type WorkerDeps, runLoop } from "../src/index.js";

const settings = { leaseSeconds: 60, pollMs: 1000, batch: 10 };
const SHA = "0123456789abcdef0123456789abcdef01234567";

describePg("worker heartbeat (real Postgres)", () => {
  let pgx: FreshPostgres;
  const deps = (db: Db, now: () => Date): WorkerDeps =>
    ({ db, now, jobBudgetMs: 1_000 }) as unknown as WorkerDeps;
  /**
   * Runs the loop for exactly `polls` idle polls, with `advanceMs` of clock between polls. The
   * deps carry no CMS: these tests rely on a fresh database with no job to claim.
   */
  const idle = async (db: Db, polls: number, advanceMs: number, heartbeat?: HeartbeatSettings) => {
    let t = Date.parse("2027-03-04T10:00:00Z");
    let seen = 0;
    const stop = new AbortController();
    await runLoop(
      deps(db, () => new Date(t)),
      { ...settings, ...(heartbeat === undefined ? {} : { heartbeat }) },
      stop.signal,
      () => {
        t += advanceMs;
        if (++seen >= polls) stop.abort();
        return Promise.resolve();
      },
    );
  };
  /** A database handle that counts the statements sent through it (claim_jobs is one each). */
  const counting = (db: Db) => {
    const seen = { statements: 0 };
    const proxy = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "execute") seen.statements++;
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    return { db: proxy, seen };
  };
  const beats = async () =>
    (
      await pgx.adminPool.query<{ worker_id: string; release_sha: string; xmin: string }>(
        "select worker_id, release_sha, xmin::text from worker_heartbeats order by worker_id",
      )
    ).rows;

  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("without a heartbeat setting the loop writes none (existing callers are unchanged)", async () => {
    await idle(pgx.app, 2, 1000);
    expect(await beats()).toEqual([]);
  });

  it("an idle worker beats on each poll, as the runtime role, with its id and release", async () => {
    await idle(pgx.app, 1, 1000, { workerId: "worker-a", releaseSha: SHA });
    const [first] = await beats();
    expect(first).toMatchObject({ worker_id: "worker-a", release_sha: SHA });
    await idle(pgx.app, 3, 1000, { workerId: "worker-a", releaseSha: SHA });
    const [later] = await beats();
    expect(later?.xmin).not.toBe(first?.xmin);
    expect((await latestWorkerHeartbeat(pgx.app))?.workerId).toBe("worker-a");
    expect(await beats()).toHaveLength(1);
  });

  it("a busy worker does not beat more than once per poll interval", async () => {
    let writes = 0;
    const write = () => {
      writes++;
      return Promise.resolve();
    };
    // Six iterations with the clock standing still: one beat, at the start.
    await idle(pgx.app, 6, 0, { workerId: "worker-b", releaseSha: "dev", write });
    expect(writes).toBe(1);
    // The clock moves a full interval between polls: one beat per poll.
    writes = 0;
    await idle(pgx.app, 4, 1000, { workerId: "worker-b", releaseSha: "dev", write });
    expect(writes).toBe(4);
  });

  it("SIGTERM during the heartbeat: no claim is made afterwards", async () => {
    // The loop promises "no new claim after the signal" (runLoop). The heartbeat is awaited
    // before the claim, so the signal can arrive while it is in flight.
    const { db, seen } = counting(pgx.app);
    const stop = new AbortController();
    const order: string[] = [];
    await runLoop(
      deps(db, () => new Date()),
      {
        ...settings,
        heartbeat: {
          workerId: "worker-s",
          releaseSha: "dev",
          write: () => {
            order.push("beat");
            stop.abort();
            return Promise.resolve();
          },
        },
      },
      stop.signal,
      () => {
        order.push("wait");
        return Promise.resolve();
      },
    );
    expect(order).toEqual(["beat"]);
    expect(seen.statements).toBe(0);
  });

  it("the claim time is taken after the heartbeat, so a slow beat does not shorten the lease", async () => {
    const { db } = counting(pgx.app);
    let t = Date.parse("2027-03-04T10:00:00Z");
    const times: number[] = [];
    const clock = () => {
      times.push(t);
      return new Date(t);
    };
    const stop = new AbortController();
    await runLoop(
      deps(db, clock),
      {
        ...settings,
        heartbeat: {
          workerId: "worker-t",
          releaseSha: "dev",
          write: () => {
            t += 20_000; // the write took 20 s
            return Promise.resolve();
          },
        },
      },
      stop.signal,
      () => {
        stop.abort();
        return Promise.resolve();
      },
    );
    // The last clock reading before the claim is after the slow write.
    expect(times.at(-1)).toBe(Date.parse("2027-03-04T10:00:20Z"));
  });

  it("a clock that steps backwards does not silence the heartbeat", async () => {
    let writes = 0;
    let t = Date.parse("2027-03-04T10:00:00Z");
    let polls = 0;
    const stop = new AbortController();
    await runLoop(
      deps(pgx.app, () => new Date(t)),
      {
        ...settings,
        heartbeat: {
          workerId: "worker-n",
          releaseSha: "dev",
          write: () => {
            writes++;
            return Promise.resolve();
          },
        },
      },
      stop.signal,
      () => {
        t -= 3_600_000; // one hour back on every poll
        if (++polls >= 3) stop.abort();
        return Promise.resolve();
      },
    );
    expect(writes).toBe(3);
  });

  it("the configuration of the entry point reaches the loop: loadConfig → runLoop writes a row", async () => {
    const config = loadConfig({
      LEVYRAIL_ENV: "development",
      LEVYRAIL_WORKER_ID: "wired-worker",
      LEVYRAIL_RELEASE_SHA: SHA,
    });
    const stop = new AbortController();
    await runLoop(
      deps(pgx.app, () => new Date()),
      config,
      stop.signal,
      () => {
        stop.abort();
        return Promise.resolve();
      },
    );
    expect(await beats()).toContainEqual(
      expect.objectContaining({ worker_id: "wired-worker", release_sha: SHA }),
    );
  });

  it("a heartbeat write that never returns does not gate the jobs, and the worker still stops", async () => {
    // C4 review of #223: a stalled statement must not turn the heartbeat into a gate.
    const { db, seen } = counting(pgx.app);
    const stop = new AbortController();
    let polls = 0;
    const started = Date.now();
    const done = runLoop(
      deps(db, () => new Date()),
      {
        ...settings,
        pollMs: 50,
        heartbeat: {
          workerId: "worker-h",
          releaseSha: "dev",
          write: () => new Promise(() => undefined),
        },
      },
      stop.signal,
      async (_ms, signal) => {
        polls++;
        if (!signal.aborted) await new Promise((r) => setTimeout(r, 5));
      },
    );
    // The loop goes on to claim although no heartbeat ever settles.
    while (seen.statements < 2 && Date.now() - started < 3_000)
      await new Promise((r) => setTimeout(r, 10));
    expect(seen.statements).toBeGreaterThanOrEqual(2);
    expect(polls).toBeGreaterThanOrEqual(1);
    stop.abort();
    const ended = await Promise.race([
      done.then(() => "ended"),
      new Promise((r) => {
        setTimeout(() => {
          r("still running");
        }, 1_000);
      }),
    ]);
    expect(ended).toBe("ended");
  });

  it("an unsettled heartbeat write is never joined by a second one (single flight)", async () => {
    // C4 re-review of #223: each abandoned write holds a connection; one per poll takes the pool.
    let started = 0;
    let polls = 0;
    const stop = new AbortController();
    await runLoop(
      deps(pgx.app, () => new Date()),
      {
        ...settings,
        pollMs: 20,
        heartbeat: {
          workerId: "worker-f",
          releaseSha: "dev",
          write: () => {
            started++;
            return new Promise(() => undefined);
          },
        },
      },
      stop.signal,
      async (_ms, signal) => {
        if (++polls >= 8) stop.abort();
        if (!signal.aborted) await new Promise((r) => setTimeout(r, 25));
      },
    );
    expect(polls).toBeGreaterThanOrEqual(8);
    expect(started).toBe(1);
  });

  it("with the table locked, the database ends the write itself and jobs are still claimed", async () => {
    const locker = await pgx.adminPool.connect();
    try {
      await locker.query("begin");
      await locker.query("lock table worker_heartbeats in access exclusive mode");
      // The write alone: refused by the lock timeout, well inside a second.
      const t0 = Date.now();
      await expect(workerHeartbeat(pgx.app, "worker-l", "dev", 200)).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(2_000);
      // The loop: fifteen polls against the locked table.
      const { db, seen } = counting(pgx.app);
      let polls = 0;
      const stop = new AbortController();
      await runLoop(
        deps(db, () => new Date()),
        { ...settings, pollMs: 30, heartbeat: { workerId: "worker-l", releaseSha: "dev" } },
        stop.signal,
        async (_ms, signal) => {
          if (++polls >= 15) stop.abort();
          if (!signal.aborted) await new Promise((r) => setTimeout(r, 30));
        },
      );
      const waiting = await pgx.adminPool.query<{ n: string }>(
        `select count(*)::text as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock' and query like '%worker_heartbeat%'`,
      );
      expect(Number(waiting.rows[0]?.n)).toBeLessThanOrEqual(1);
      expect(seen.statements).toBeGreaterThanOrEqual(10);
    } finally {
      await locker.query("rollback");
      locker.release();
    }
    // Once the lock is gone the next beat lands.
    await workerHeartbeat(pgx.app, "worker-l", "dev");
    expect((await beats()).some((b) => b.worker_id === "worker-l")).toBe(true);
  });

  it("a failing heartbeat never stops the loop", async () => {
    let tries = 0;
    const write = () => {
      tries++;
      return Promise.reject(new Error("database refused"));
    };
    await idle(pgx.app, 3, 1000, { workerId: "worker-c", releaseSha: "dev", write });
    expect(tries).toBe(3);
    // The real function with a release the database refuses: no row, and the loop still ends.
    await idle(pgx.app, 2, 1000, { workerId: "worker-c", releaseSha: "NOT-A-SHA" });
    expect((await beats()).some((b) => b.worker_id === "worker-c")).toBe(false);
  });
});

describe("worker identity from the environment", () => {
  const dev = { LEVYRAIL_ENV: "development" };
  it("release: LEVYRAIL_RELEASE_SHA, else RENDER_GIT_COMMIT, else dev", () => {
    expect(loadConfig({ ...dev }).heartbeat.releaseSha).toBe("dev");
    expect(loadConfig({ ...dev, RENDER_GIT_COMMIT: SHA }).heartbeat.releaseSha).toBe(SHA);
    expect(
      loadConfig({ ...dev, RENDER_GIT_COMMIT: SHA, LEVYRAIL_RELEASE_SHA: "abcdef0" }).heartbeat
        .releaseSha,
    ).toBe("abcdef0");
  });
  it("a malformed release or worker id refuses start-up, naming the variable and never the value", () => {
    for (const vars of [
      { LEVYRAIL_RELEASE_SHA: "main-s3cr3t" },
      { RENDER_GIT_COMMIT: "ABCDEF0-s3cr3t" },
      { LEVYRAIL_WORKER_ID: "has space s3cr3t" },
      { LEVYRAIL_WORKER_ID: "w".repeat(129) },
    ]) {
      let message = "";
      try {
        loadConfig({ ...dev, ...vars });
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        message = String(e);
      }
      expect(message).toContain(Object.keys(vars)[0] ?? "?");
      expect(message).not.toContain("s3cr3t");
    }
  });
  it("an empty variable is unset, as for the other worker settings", () => {
    expect(
      loadConfig({ ...dev, LEVYRAIL_RELEASE_SHA: "", RENDER_GIT_COMMIT: SHA }).heartbeat.releaseSha,
    ).toBe(SHA);
    expect(
      loadConfig({ ...dev, LEVYRAIL_RELEASE_SHA: "", RENDER_GIT_COMMIT: "" }).heartbeat.releaseSha,
    ).toBe("dev");
    expect(loadConfig({ ...dev, LEVYRAIL_WORKER_ID: "" }).heartbeat.workerId).toMatch(
      /^[A-Za-z0-9]/,
    );
  });
  it("the default id prefers the host's instance id, so two instances never share a row", () => {
    expect(loadConfig({ ...dev, RENDER_INSTANCE_ID: "srv-abc123-xyz" }).heartbeat.workerId).toBe(
      "srv-abc123-xyz",
    );
    expect(loadConfig({ ...dev, RENDER_INSTANCE_ID: "bad id" }).heartbeat.workerId).toMatch(
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,
    );
  });
  it("worker id: LEVYRAIL_WORKER_ID, else host and process id in the accepted format", () => {
    expect(loadConfig({ ...dev, LEVYRAIL_WORKER_ID: "srv-1:worker" }).heartbeat.workerId).toBe(
      "srv-1:worker",
    );
    expect(loadConfig({ ...dev }).heartbeat.workerId).toMatch(
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,
    );
  });
});
