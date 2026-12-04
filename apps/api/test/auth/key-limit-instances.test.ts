// ADR-005 §5.7: "the counters survive an API restart; two API instances share one counter" for the
// per-key limit (the per-IP one is tested in rate-limit.test.ts and magic-link-request.pg.test.ts).
// PGlite with all migrations. Two tenants (the harness): A's key is limited, B's is not.
import { randomUUID } from "node:crypto";
import type { Db } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/index.js";
import { PEPPER, T0, setupActions } from "../actions-harness.js";
import { awaitSafeWindow } from "./window-guard.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
  await awaitSafeWindow();
});
afterEach(async () => {
  await t.client.close();
});

/** A new instance over the same database: a replica, or the same service after a restart. */
const instance = (db: Db) =>
  createApp({
    db,
    apiKey: { pepper: PEPPER },
    now: () => T0,
    logger: { error: () => undefined },
    rateLimit: {
      ipHashKey: "k".repeat(32),
      ipPerMinute: 1000, // the per-IP limit is not what this file is about
      keyPerMinute: 3,
      trustedProxyHops: 1,
      logger: { error: () => undefined },
    },
  });
const get = (app: ReturnType<typeof instance>, key: string) =>
  app.request(`/v1/actions/${randomUUID()}`, {
    headers: { Authorization: `Bearer ${key}`, "X-Forwarded-For": "203.0.113.7" },
  });

describe("per-key limit across instances", () => {
  it("is in the database: a restarted instance and a second replica still refuse that key only", async () => {
    const keyA = await t.humanKey(t.A);
    const keyB = await t.humanKey(t.B);
    const first = instance(t.db);
    for (let i = 0; i < 3; i++) expect((await get(first, keyA)).status).not.toBe(429);
    // Nothing of the first instance is in memory of the next ones.
    for (const next of [instance(t.db), instance(t.db)]) {
      const refused = await get(next, keyA);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
      // Tenant B's key, on the same instance and from the same address, still has its own count.
      expect((await get(next, keyB)).status).not.toBe(429);
    }
  });

  it("the replicas share one count: three requests spread over three instances use up the limit", async () => {
    const key = await t.humanKey(t.A);
    const instances = [instance(t.db), instance(t.db), instance(t.db)];
    for (const app of instances) expect((await get(app, key)).status).not.toBe(429);
    expect((await get(instance(t.db), key)).status).toBe(429);
  });
});
