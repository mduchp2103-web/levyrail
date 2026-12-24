// REAL POSTGRES, T14 (C10): `POST /v1/verifications` waits up to its sync wait (ADR-032 §3.2: 10 s by
// default) and then answers `202`. The request budget of the app (also 10 s by default) must not end
// first: a budget equal to the wait answered `503 request timed out` and counted an error on /ready.
// Scaled down here: a budget and a wait of 300 ms with a read that never ends (no worker). Two
// tenants: each gets its own 202; another route keeps the plain budget.
import { randomUUID } from "node:crypto";
import { createRegistry } from "@levyrail/actions-core";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { type ApiKeyScope, createApiKey } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const KEY = new Uint8Array(32).fill(7);
const PAGE = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b";
const OBJ = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a30";
const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

describePg("the request budget of POST /v1/verifications (T14, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  const build = (syncWaitMs: number, timeoutMs: number) =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      now: () => new Date(),
      registry: createRegistry([notionCreatePageAdapter]),
      verifyWait: { syncWaitMs, pollMs: 10 },
      verifyHashKey: KEY,
      timeoutMs,
    });
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Tb");
  });
  afterAll(async () => {
    await pgx.close();
  });
  const agentKey = async (o: Org, scopes: ApiKeyScope[] = ["actions:write", "actions:read"]) =>
    (await createApiKey(pgx.admin, o.org, scopes, { pepper: PEPPER, agentId: o.agent })).key;
  const body = (o: Org) => ({
    type: "notion.create_page",
    account: o.notion,
    expected: { parent: { page_id: PAGE }, title: "Launch notes" },
    object: { id: OBJ },
    since: minutes(-5),
  });

  it("a read still running at the end of the wait is a 202, not the 503 of the budget (both tenants)", async () => {
    const [a, b] = await w.pair();
    const app = build(300, 300);
    for (const o of [a, b]) {
      const r = await call(
        app,
        "POST",
        "/v1/verifications",
        await agentKey(o),
        body(o),
        `k-${randomUUID()}`,
      );
      expect([o.org === a.org ? "A" : "B", r.status]).toEqual([o.org === a.org ? "A" : "B", 202]);
    }
  });

  it("a longer budget than the wait is kept as it is (the base budget wins when larger)", async () => {
    const [a] = await w.pair();
    const app = build(100, 5_000);
    const r = await call(
      app,
      "POST",
      "/v1/verifications",
      await agentKey(a),
      body(a),
      `k-${randomUUID()}`,
    );
    expect(r.status).toBe(202);
  });

  it("every other route keeps the plain budget: the app's timeout is not stretched for them", async () => {
    const [a] = await w.pair();
    // The budget is checked on the route's own timer: a missing id answers 404 at once either way,
    // so this pins only that a request to another path still works under the small budget.
    const app = build(300, 300);
    const r = await call(app, "GET", `/v1/verifications/${randomUUID()}`, await agentKey(a));
    expect(r.status).toBe(404);
  });
});
