// REAL POSTGRES, ADR-032 §3.8, #1917: attack cases for the daily limit of new verifications (C10,
// independent tester; verifications-quota.pg.test.ts holds the acceptance cases and the database
// function has its own file). What is tried here, over HTTP: many requests at once at the limit (the
// count is exact, never one over); replays and new keys mixed at the limit; every other refusal
// (a bad body, no key, a wrong key, a foreign account, a conflict of one key) takes no unit; a limit
// that a request tries to name (a body field, a header, a query) changes nothing; the count is the
// org's, not a key's; reads never count; one org's rush does not move another's; and a refusal tells
// nothing of another org. Two tenants (A, B) throughout.
import { randomUUID } from "node:crypto";
import { createRegistry } from "@levyrail/actions-core";
import { notionCreatePageAdapter } from "@levyrail/connectors-verified";
import { UsageResponse } from "@levyrail/contracts/api";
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

describePg("the daily limit of verifications under attack (ADR-032 §3.8, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  const build = (limit: number) =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      now: () => new Date(),
      registry: createRegistry([notionCreatePageAdapter]),
      verifyWait: { syncWaitMs: 50, pollMs: 10 },
      verifyHashKey: KEY,
      dailyVerificationLimit: limit,
    });

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Qa");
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
  const post = async (
    a: ReturnType<typeof build>,
    key: string,
    b: unknown,
    idem = `k-${randomUUID()}`,
  ): Promise<Response> => await call(a, "POST", "/v1/verifications", key, b, idem);
  const get = async (a: ReturnType<typeof build>, key: string, path: string): Promise<Response> =>
    await call(a, "GET", path, key);
  const stored = (o: Org) =>
    queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from verifications where org_id = ${o.org}::uuid`,
    ).then((r) => Number(r[0]?.n));
  const used = async (a: ReturnType<typeof build>, key: string) => {
    const r = await get(a, key, "/v1/usage");
    expect(r.status).toBe(200);
    return UsageResponse.parse(await r.json()).verifications?.used;
  };
  const tally = (rs: Response[]) => {
    const t: Record<number, number> = {};
    for (const r of rs) t[r.status] = (t[r.status] ?? 0) + 1;
    return t;
  };

  it("thirty requests at once at a limit of 20: exactly 20 stored and 10 refused, and the refused store nothing", async () => {
    const [a] = await w.pair();
    const app = build(20);
    const key = await agentKey(a);
    const rs = await Promise.all(Array.from({ length: 30 }, () => post(app, key, body(a))));
    expect(tally(rs)).toEqual({ 202: 20, 429: 10 });
    for (const r of rs.filter((x) => x.status === 429)) {
      const wait = Number(r.headers.get("Retry-After"));
      expect(Number.isInteger(wait) && wait >= 1 && wait <= 86_400).toBe(true);
    }
    expect(await stored(a)).toBe(20);
    expect(await used(app, key)).toBe(20);
  });

  it("replays and new keys at the limit, at once: every replay is the same record, every new key is refused", async () => {
    const [a] = await w.pair();
    const app = build(3);
    const key = await agentKey(a);
    const fixed = body(a);
    const first = await Promise.all(
      [1, 2, 3].map((n) => post(app, key, n === 1 ? fixed : body(a), `fixed-${String(n)}`)),
    );
    expect(tally(first)).toEqual({ 202: 3 });
    const id = ((await first[0]?.json()) as { verification_id: string }).verification_id;
    const mixed = await Promise.all([
      ...Array.from({ length: 10 }, () => post(app, key, fixed, "fixed-1")),
      ...Array.from({ length: 10 }, () => post(app, key, body(a))),
    ]);
    expect(tally(mixed)).toEqual({ 200: 10, 429: 10 });
    for (const r of mixed.filter((x) => x.status === 200))
      expect(((await r.json()) as { verification_id: string }).verification_id).toBe(id);
    expect(await stored(a)).toBe(3);
    expect(await used(app, key)).toBe(3);
  });

  it("no other refusal takes a unit: a bad body, no key, a wrong key, a read-only key, a foreign account, a conflict", async () => {
    const [a, b] = await w.pair();
    const app = build(2);
    const key = await agentKey(a);
    const readOnly = await agentKey(a, ["actions:read"]);
    const first = body(a);
    expect((await post(app, key, first, "one")).status).toBe(202); // the first unit
    const refusals = [
      post(app, key, { ...body(a), nope: 1 }),
      post(app, key, { ...body(a), type: "nope.nothing" }),
      post(app, key, { ...body(a), expected: "x" }),
      post(app, key, body(a, { account: b.notion })), // another org's account
      post(app, key, body(a), "bad key with space"),
      post(app, readOnly, body(a)),
      post(app, "lr_live_not_a_key", body(a)),
      // one key, another `expected`: a real conflict (a top-level `title` would be an unknown field)
      post(app, key, body(a, { expected: { parent: { page_id: PAGE }, title: "other" } }), "one"),
    ];
    const statuses = (await Promise.all(refusals)).map((r) => r.status);
    for (const s of statuses) expect([400, 401, 403, 404, 409, 422]).toContain(s);
    expect(statuses.at(-1)).toBe(409); // the conflict is the conflict, not a bad body
    expect(await stored(a)).toBe(1);
    expect(await used(app, key)).toBe(1);
    expect((await post(app, key, body(a))).status).toBe(202); // the second unit is still there
    expect((await post(app, key, body(a))).status).toBe(429);
  });

  it("the limit cannot be named by the request: a body field, a header and a query change nothing", async () => {
    const [a] = await w.pair();
    const app = build(1);
    const key = await agentKey(a);
    expect((await post(app, key, body(a))).status).toBe(202);
    for (const field of ["max_per_day", "limit", "daily_limit", "quota", "free_per_day"]) {
      const r = await post(app, key, { ...body(a), [field]: 1_000_000 });
      expect(r.status, field).toBe(400);
    }
    for (const [name, value] of [
      ["X-Levyrail-Max-Per-Day", "1000000"],
      ["X-Max-Per-Day", "1000000"],
      ["X-Quota-Limit", "1000000"],
      ["X-Forwarded-For", "127.0.0.1"], // not a limit: a probe that nothing changes
    ] as const) {
      const r = await app.request("/v1/verifications", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `"k-${randomUUID()}"`,
          [name]: value,
        },
        body: JSON.stringify(body(a)),
      });
      expect(r.status, name).toBe(429);
    }
    for (const q of ["max_per_day=1000000", "limit=1000000", "daily_limit=1000000"]) {
      const r = await app.request(`/v1/verifications?${q}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `"k-${randomUUID()}"`,
        },
        body: JSON.stringify(body(a)),
      });
      expect(r.status, q).toBe(429); // an unknown query is ignored: the limit is still 1
    }
    expect(await stored(a)).toBe(1);
  });

  it("the count is the org's, not a key's: two keys of one org share one day", async () => {
    const [a] = await w.pair();
    const app = build(2);
    const k1 = await agentKey(a);
    const k2 = await agentKey(a);
    expect((await post(app, k1, body(a))).status).toBe(202);
    expect((await post(app, k2, body(a))).status).toBe(202);
    expect((await post(app, k1, body(a))).status).toBe(429);
    expect((await post(app, k2, body(a))).status).toBe(429);
    expect(await used(app, k1)).toBe(2);
    expect(await used(app, k2)).toBe(2);
  });

  it("the day's count follows the verifications created, per org: 3 and 1, never 0 and never each other's", async () => {
    const [a, b] = await w.pair();
    const app = build(50);
    const ka = await agentKey(a);
    const kb = await agentKey(b);
    expect([await used(app, ka), await used(app, kb)]).toEqual([0, 0]);
    for (let i = 0; i < 3; i += 1) expect((await post(app, ka, body(a))).status).toBe(202);
    expect((await post(app, kb, body(b))).status).toBe(202);
    expect([await used(app, ka), await used(app, kb)]).toEqual([3, 1]);
    expect([await stored(a), await stored(b)]).toEqual([3, 1]);
  });

  it("reads never count: fifty reads of a verification and of the usage leave the day as it was", async () => {
    const [a] = await w.pair();
    const app = build(2);
    const key = await agentKey(a);
    const made = await post(app, key, body(a));
    const id = ((await made.json()) as { verification_id: string }).verification_id;
    const reads = await Promise.all([
      ...Array.from({ length: 50 }, () => get(app, key, `/v1/verifications/${id}`)),
      ...Array.from({ length: 50 }, () => get(app, key, "/v1/usage")),
    ]);
    expect(tally(reads)).toEqual({ 200: 100 });
    expect(await used(app, key)).toBe(1);
    expect(await stored(a)).toBe(1);
  });

  it("one org's rush does not touch another's: A hammered at its limit, B still gets all of its own", async () => {
    const [a, b] = await w.pair();
    const app = build(5);
    const ka = await agentKey(a);
    const kb = await agentKey(b);
    const rs = await Promise.all([
      ...Array.from({ length: 40 }, () => post(app, ka, body(a))),
      ...Array.from({ length: 5 }, () => post(app, kb, body(b))),
    ]);
    const forA = rs.slice(0, 40);
    const forB = rs.slice(40);
    expect(tally(forA)).toEqual({ 202: 5, 429: 35 });
    expect(tally(forB)).toEqual({ 202: 5 });
    expect(await stored(a)).toBe(5);
    expect(await stored(b)).toBe(5);
    expect(await used(app, ka)).toBe(5);
    expect(await used(app, kb)).toBe(5);
  });

  it("a refusal says nothing of what was claimed or of another org", async () => {
    const [a, b] = await w.pair();
    const app = build(1);
    const ka = await agentKey(a);
    const kb = await agentKey(b);
    expect((await post(app, kb, body(b))).status).toBe(202);
    expect((await post(app, ka, body(a))).status).toBe(202);
    const r = await post(app, ka, body(a, { expected: { parent: { page_id: PAGE }, title: "secret-title-77" } })); // prettier-ignore
    expect(r.status).toBe(429);
    const text = await r.text();
    for (const leak of ["secret-title-77", b.org, b.notion, b.agent, a.org, ka, kb]) expect(text).not.toContain(leak); // prettier-ignore
  });
});
