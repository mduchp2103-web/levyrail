// Spec LEV-005 §1.6: /ready is 200 only when the database answers in time and its newest
// migration is the build's; the worker heartbeat is reported and never a gate.
// Two tenants: N/A — the route reads no tenant data and its answer carries none (asserted below).
import type { Db } from "@levyrail/db";
import { workerHeartbeat } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { buildMigrationHash } from "../src/ready.js";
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
      worker: { heartbeat_age_ms: null, release_sha: null },
    });
  });

  it("reports the newest worker heartbeat with its age on the database clock", async () => {
    await workerHeartbeat(t.db, "worker-1", "abc1234");
    const body = (await (await t.app.request("/ready")).json()) as {
      worker: { heartbeat_age_ms: number; release_sha: string };
    };
    expect(body.worker.release_sha).toBe("abc1234");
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
    const broken = {
      execute: () => Promise.reject(new Error("connect ECONNREFUSED postgres://u:pw-canary@db/x")),
    } as unknown as Db;
    const res = await appWith(broken).request("/ready");
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ status: "not_ready", reason: "database" });
    expect(text).not.toMatch(/canary|ECONN|postgres/);
  });

  it("is 503 database when the database does not answer within the budget", async () => {
    const hanging = { execute: () => new Promise(() => undefined) } as unknown as Db;
    const started = Date.now();
    const res = await appWith(hanging, { readyTimeoutMs: 50 }).request("/ready");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "not_ready", reason: "database" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a failing heartbeat read does not make the API unready", async () => {
    let calls = 0;
    const real = t.db;
    const flaky = {
      execute: (q: unknown) => {
        calls += 1;
        // First statement is the schema version; the second is the heartbeat.
        return calls === 2
          ? Promise.reject(new Error("heartbeat"))
          : (real as unknown as { execute: (q: unknown) => Promise<unknown> }).execute(q);
      },
    } as unknown as Db;
    const res = await appWith(flaky).request("/ready");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { worker: unknown }).worker).toEqual({
      heartbeat_age_ms: null,
      release_sha: null,
    });
  });

  it("the answer holds no tenant data and /health stays independent of the database", async () => {
    const text = await (await t.app.request("/ready")).text();
    for (const id of [t.A.org, t.B.org, t.A.user, t.A.agent]) expect(text).not.toContain(id);
    const hanging = { execute: () => new Promise(() => undefined) } as unknown as Db;
    expect((await appWith(hanging).request("/health")).status).toBe(200);
  });

  it("the build's migration hash is a SHA-256 of the newest migration file", () => {
    expect(buildMigrationHash()).toMatch(/^[0-9a-f]{64}$/);
  });
});
