// REAL POSTGRES: the worker writes its heartbeat on every poll (issue #192, LEV-005 §1.6).
// worker_heartbeats holds no tenant data, so the two-tenant rule does not apply to this file.
import { type Db, latestWorkerHeartbeat } from "@levyrail/db";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { type WorkerDeps, runLoop } from "../src/index.js";

const settings = { leaseSeconds: 60, pollMs: 1000, batch: 10 };
const SHA = "0123456789abcdef0123456789abcdef01234567";

describePg("worker heartbeat (real Postgres)", () => {
  let pgx: FreshPostgres;
  const deps = (db: Db, now: () => Date): WorkerDeps =>
    ({ db, now, jobBudgetMs: 1_000 }) as unknown as WorkerDeps;
  /** Runs the loop for exactly `polls` idle polls, with `advanceMs` of clock between polls. */
  const idle = async (db: Db, polls: number, advanceMs: number, heartbeat?: object) => {
    let t = Date.parse("2027-03-04T10:00:00Z");
    let seen = 0;
    const stop = new AbortController();
    await runLoop(
      deps(db, () => new Date(t)),
      { ...settings, ...(heartbeat === undefined ? {} : { heartbeat }) } as never,
      stop.signal,
      () => {
        t += advanceMs;
        if (++seen >= polls) stop.abort();
        return Promise.resolve();
      },
    );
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
  it("a malformed release or worker id refuses start-up, naming the variable only", () => {
    for (const vars of [
      { LEVYRAIL_RELEASE_SHA: "main" },
      { LEVYRAIL_RELEASE_SHA: "" },
      { RENDER_GIT_COMMIT: "ABCDEF0" },
      { LEVYRAIL_WORKER_ID: "" },
      { LEVYRAIL_WORKER_ID: "has space" },
      { LEVYRAIL_WORKER_ID: "w".repeat(129) },
    ]) {
      expect(() => loadConfig({ ...dev, ...vars })).toThrow(ConfigError);
      expect(() => loadConfig({ ...dev, ...vars })).toThrow(Object.keys(vars)[0] ?? "");
    }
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
