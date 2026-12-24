// REAL POSTGRES, ADR-032 §3.8, #1917: the free daily limit of new verifications. Two tenants (A, B).
// What is proved: the Nth new verification of a day is stored and the N+1th is a `429
// quota_exceeded` with a `Retry-After` from the database clock and nothing stored; a replay at the
// limit is never counted and never refused; one org's day does not move another's; a limit of 0
// refuses the first; and `GET /v1/usage` reports `verifications` with the same count, the same
// day and the same reset as the limit enforces.
import { randomUUID } from "node:crypto";
import { UsageResponse } from "@levyrail/contracts/api";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { createRegistry } from "@levyrail/actions-core";
import { type ApiKeyScope, createApiKey } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const KEY = new Uint8Array(32).fill(7);
const PAGE = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b";
const OBJ = "0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a30";
const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

describePg("the daily limit of verifications (ADR-032 §3.8, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  const build = (limit?: number) =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      now: () => new Date(),
      registry: createRegistry([notionCreatePageAdapter]),
      verifyWait: { syncWaitMs: 50, pollMs: 10 },
      verifyHashKey: KEY,
      ...(limit === undefined ? {} : { dailyVerificationLimit: limit }),
    });

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Qt");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const agentKey = async (o: Org, scopes: ApiKeyScope[] = ["actions:write", "actions:read"]) =>
    (await createApiKey(pgx.admin, o.org, scopes, { pepper: PEPPER, agentId: o.agent })).key;
  const body = (o: Org, over: Record<string, unknown> = {}) => ({
    type: "notion.create_page",
    account: o.notion,
    expected: { parent: { page_id: PAGE }, title: "Launch notes" },
    object: { id: OBJ },
    since: minutes(-5),
    ...over,
  });
  const post = (a: ReturnType<typeof build>, key: string, b: unknown, idem = `k-${randomUUID()}`) =>
    call(a, "POST", "/v1/verifications", key, b, idem);
  const stored = (o: Org) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from verifications where org_id = ${o.org}::uuid`,
    ).then((r) => Number(r[0]?.n));
  const usage = async (a: ReturnType<typeof build>, key: string) => {
    const r = await call(a, "GET", "/v1/usage", key);
    expect(r.status).toBe(200);
    return UsageResponse.parse(await r.json());
  };

  it("the N+1th new verification is a 429 with Retry-After, and nothing is stored for it", async () => {
    const [a] = await w.pair();
    const app = build(2);
    const key = await agentKey(a);
    expect((await post(app, key, body(a))).status).toBe(202);
    expect((await post(app, key, body(a))).status).toBe(202);
    const over = await post(app, key, body(a));
    expect(over.status).toBe(429);
    expect(((await over.json()) as { code: string }).code).toBe("quota_exceeded");
    const wait = Number(over.headers.get("Retry-After"));
    expect(Number.isInteger(wait)).toBe(true);
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(86_400);
    // The wait is the time to the reset that usage reports (within the seconds the calls take).
    const resets = Date.parse((await usage(app, key)).verifications?.resets_at ?? "");
    expect(Math.abs(resets - Date.now() - wait * 1000)).toBeLessThan(10_000);
    expect(await stored(a)).toBe(2);
  });

  it("a replay at the limit is the same record: not counted and not refused", async () => {
    const [a] = await w.pair();
    const app = build(1);
    const key = await agentKey(a);
    const same = body(a); // `since` is part of the body: one body, built once
    const first = await post(app, key, same, "same-key-1");
    expect(first.status).toBe(202);
    const id = ((await first.json()) as { verification_id: string }).verification_id;
    const again = await post(app, key, same, "same-key-1");
    expect(again.status).toBe(200);
    expect(((await again.json()) as { verification_id: string }).verification_id).toBe(id);
    expect(await stored(a)).toBe(1);
    // a different key is a new verification, and the limit refuses it
    expect((await post(app, key, body(a), "same-key-2")).status).toBe(429);
    expect(await stored(a)).toBe(1);
  });

  it("B's day is its own: A at the limit does not refuse B, and B's count is not A's", async () => {
    const [a, b] = await w.pair();
    const app = build(1);
    const ka = await agentKey(a);
    const kb = await agentKey(b);
    expect((await post(app, ka, body(a))).status).toBe(202);
    expect((await post(app, ka, body(a))).status).toBe(429);
    expect((await post(app, kb, body(b))).status).toBe(202);
    expect((await usage(app, ka)).verifications?.used).toBe(1);
    expect((await usage(app, kb)).verifications?.used).toBe(1);
    expect(await stored(b)).toBe(1);
  });

  it("a limit of 0 refuses the first new verification", async () => {
    const [a] = await w.pair();
    const app = build(0);
    const r = await post(app, await agentKey(a), body(a));
    expect(r.status).toBe(429);
    expect(await stored(a)).toBe(0);
  });

  it("the default limit is 20 when the route is not told one", async () => {
    const [a] = await w.pair();
    const app = build();
    const u = await usage(app, await agentKey(a));
    expect(u.verifications).toMatchObject({ limit: 20, used: 0, remaining: 20 });
  });

  it("with no limit given, the route itself enforces 20 (usage and enforcement agree)", async () => {
    const [a] = await w.pair();
    const app = build(); // the default, as main() passes it when the setting is unset
    const key = await agentKey(a);
    for (let i = 0; i < 20; i++) expect((await post(app, key, body(a))).status).toBe(202);
    expect((await usage(app, key)).verifications).toMatchObject({ used: 20, remaining: 0 });
    const over = await post(app, key, body(a));
    expect(over.status).toBe(429);
    expect(await stored(a)).toBe(20);
  });

  it("GET /v1/usage reports the count the limit enforces, on the same day and reset as actions", async () => {
    const [a, b] = await w.pair();
    const app = build(3);
    const ka = await agentKey(a);
    const kb = await agentKey(b);
    expect((await post(app, ka, body(a))).status).toBe(202);
    expect((await post(app, ka, body(a))).status).toBe(202);
    const ua = await usage(app, ka);
    expect(ua.verifications).toMatchObject({ limit: 3, used: 2, remaining: 1 });
    expect(ua.verifications?.resets_at).toBe(ua.actions.resets_at);
    // B has none of A's count
    expect((await usage(app, kb)).verifications).toMatchObject({ limit: 3, used: 0, remaining: 3 });
    expect((await post(app, ka, body(a))).status).toBe(202);
    expect((await usage(app, ka)).verifications).toMatchObject({ used: 3, remaining: 0 });
    // verifications do not move the actions count, and actions do not move this one
    expect(ua.actions.used).toBe(0);
  });

  it("a refusal before anything is stored never uses up the limit", async () => {
    const [a] = await w.pair();
    const app = build(1);
    const key = await agentKey(a);
    // refused before anything is stored (a window the route rejects): not counted
    const bad = await post(app, key, body(a, { since: minutes(60) }));
    expect(bad.status).toBe(422);
    expect((await usage(app, key)).verifications?.used).toBe(0);
    expect((await post(app, key, body(a))).status).toBe(202);
  });
});
