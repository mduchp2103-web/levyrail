// Spec LEV-005 §1.6: /ready is 200 only when the database answers in time and its newest
// migration is the build's; the worker heartbeat is reported and never a gate.
// Two tenants: N/A — the route reads no tenant data and its answer carries none (asserted below).
import type { Db } from "@levyrail/db";
import { MIGRATIONS_FOLDER, workerHeartbeat } from "@levyrail/db";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { buildMigration, buildMigrationHash } from "../src/ready.js";
import { PEPPER, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

const appWith = (db: Db, extra: { expectedMigrationHash?: string; readyTimeoutMs?: number } = {}) =>
  createApp({ db, apiKey: { pepper: PEPPER }, logger: { error: () => undefined }, ...extra });

describe("GET /ready", () => {
  it("is 200 without a key when the schema is the build's; no heartbeat yet is not a gate", async () => {
    const res = await t.app.request("/ready");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({
      status: "ready",
      worker: { heartbeat_age_ms: null },
    });
  });

  it("reports the newest worker heartbeat with its age on the database clock", async () => {
    await workerHeartbeat(t.db, "worker-1", "abc1234");
    const body = (await (await t.app.request("/ready")).json()) as {
      worker: { heartbeat_age_ms: number };
    };
    expect(body.worker.heartbeat_age_ms).toBeGreaterThanOrEqual(0);
    expect(body.worker.heartbeat_age_ms).toBeLessThan(60_000);
  });

  it("is 503 schema when the database is on another migration than the build", async () => {
    const res = await appWith(t.db, { expectedMigrationHash: "0".repeat(64) }).request("/ready");
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(await res.json()).toEqual({ status: "not_ready", reason: "schema" });
  });

  it("is 503 database when the database fails, and leaks nothing of the error", async () => {
    const fail = () =>
      Promise.reject(new Error("connect ECONNREFUSED postgres://u:pw-canary@db/x"));
    const broken = { execute: fail, transaction: fail } as unknown as Db;
    const res = await appWith(broken).request("/ready");
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ status: "not_ready", reason: "database" });
    expect(text).not.toMatch(/canary|ECONN|postgres/);
  });

  it("is 503 database when the database does not answer within the budget", async () => {
    const hang = () => new Promise(() => undefined);
    const hanging = { execute: hang, transaction: hang } as unknown as Db;
    const started = Date.now();
    const res = await appWith(hanging, { readyTimeoutMs: 50 }).request("/ready");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "not_ready", reason: "database" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a failing heartbeat read does not make the API unready", async () => {
    // The schema check runs in a transaction; the heartbeat is read outside it and fails here.
    const real = t.db as unknown as { transaction: (f: unknown) => Promise<unknown> };
    const flaky = {
      execute: () => Promise.reject(new Error("heartbeat")),
      transaction: (f: unknown) => real.transaction(f),
    } as unknown as Db;
    const res = await appWith(flaky).request("/ready");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { worker: unknown }).worker).toEqual({ heartbeat_age_ms: null });
  });

  it("the answer holds no tenant data and /health stays independent of the database", async () => {
    const text = await (await t.app.request("/ready")).text();
    for (const id of [t.A.org, t.B.org, t.A.user, t.A.agent]) expect(text).not.toContain(id);
    const hang = () => new Promise(() => undefined);
    const hanging = { execute: hang, transaction: hang } as unknown as Db;
    expect((await appWith(hanging).request("/health")).status).toBe(200);
  });

  it("30 concurrent calls on a hanging database run one check, not 30 (C4 review of #221)", async () => {
    let checks = 0;
    const hang = () => new Promise<never>(() => undefined);
    const hanging = {
      execute: () => {
        checks += 1;
        return hang();
      },
      transaction: () => {
        checks += 1;
        return hang();
      },
    } as unknown as Db;
    const app = appWith(hanging, { readyTimeoutMs: 50 });
    const answers = await Promise.all(
      Array.from({ length: 30 }, () => Promise.resolve(app.request("/ready"))),
    );
    expect(answers.map((r) => r.status)).toEqual(Array.from({ length: 30 }, () => 503));
    expect(checks).toBe(1);
  });

  it("the check tells the database to end it: statement and lock timeouts equal to the budget", async () => {
    const seen: string[] = [];
    const real = t.db as unknown as {
      transaction: (
        f: (tx: { execute: (q: unknown) => Promise<unknown> }) => Promise<unknown>,
      ) => Promise<unknown>;
    };
    const spying = {
      execute: (q: unknown) =>
        (t.db as unknown as { execute: (q: unknown) => Promise<unknown> }).execute(q),
      transaction: (f: (tx: { execute: (q: unknown) => Promise<unknown> }) => Promise<unknown>) =>
        real.transaction((tx) =>
          f({
            execute: (q: unknown) => {
              seen.push(JSON.stringify(q));
              return tx.execute(q);
            },
          }),
        ),
    } as unknown as Db;
    const res = await appWith(spying, { readyTimeoutMs: 1234 }).request("/ready");
    expect(res.status).toBe(200);
    expect(seen[0]).toMatch(/statement_timeout/);
    expect(seen[0]).toMatch(/lock_timeout/);
    expect(seen[0]).toMatch(/1234/);
  });

  it("the public answer does not name the deployed commit", async () => {
    await workerHeartbeat(t.db, "worker-1", "abc1234");
    const text = await (await appWith(t.db).request("/ready")).text();
    expect(text).not.toContain("abc1234");
    expect(JSON.parse(text)).toMatchObject({ status: "ready" });
  });

  // Issue #273 (C7): a rollback to an older SHA must become ready on a database that is ahead.
  describe("database ahead of or behind the build", () => {
    const build = buildMigration();
    // A build one migration older than the database: its migration IS in the database's history
    // (issue #292: "ahead" needs that, a later row alone proves nothing).
    const [prev] = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).slice(-2);
    if (prev === undefined) throw new Error("the build needs at least two migrations");
    const older = { hash: prev.hash, createdAt: BigInt(prev.folderMillis) };
    // A build whose migration is not in the database's history, though the database is later.
    const foreign = { hash: "1".repeat(64), createdAt: build.createdAt - 1000n };
    const newer = { hash: "2".repeat(64), createdAt: build.createdAt + 1000n };
    const withBuild = (expectedMigration: { hash: string; createdAt: bigint }) =>
      createApp({ db: t.db, apiKey: { pepper: PEPPER }, expectedMigration });

    it("equal → 200, schema current", async () => {
      const res = await withBuild(build).request("/ready");
      expect(res.status).toBe(200);
      expect(res.headers.get("Levyrail-Schema")).toBe("current");
      expect(await res.json()).toMatchObject({ status: "ready" });
    });
    it("the database is ahead of the build (a rolled-back release) → 200, schema ahead", async () => {
      const res = await withBuild(older).request("/ready");
      expect(res.status).toBe(200);
      expect(res.headers.get("Levyrail-Schema")).toBe("ahead");
      expect(await res.json()).toMatchObject({ status: "ready" });
    });
    it("a later database that lacks the build's migration is another history → 503 schema (C4 on #279)", async () => {
      const res = await withBuild(foreign).request("/ready");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "not_ready", reason: "schema" });
    });
    it("a later database whose history cannot be read is not ready, and says nothing of why → 503 schema", async () => {
      await t.client.exec("drop function levyrail_schema_has(text)");
      const res = await withBuild(older).request("/ready");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "not_ready", reason: "schema" });
    });
    it("the database is behind the build (migration not run yet) → 503 schema", async () => {
      const res = await withBuild(newer).request("/ready");
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "not_ready", reason: "schema" });
    });
    it("same migration time but another hash (a different history) → 503 schema", async () => {
      const res = await withBuild({ hash: "3".repeat(64), createdAt: build.createdAt }).request(
        "/ready",
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "not_ready", reason: "schema" });
    });
  });

  it("the build's migration hash is a SHA-256 of the newest migration file", () => {
    expect(buildMigrationHash()).toMatch(/^[0-9a-f]{64}$/);
  });
});
