// POST /v1/actions and the daily action quota (ADR-005 §2.10, docs/api-spec-v1.md): 429
// quota_exceeded with Retry-After, nothing written, a replay still answered. Tenants A and B.
import { PROBLEM_CONTENT_TYPE } from "@levyrail/contracts";
import { actions, orgDailyUsage } from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { DEFAULT_DAILY_ACTIONS } from "../src/routes/actions.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
const DAY = 24 * HOUR;
let now = T0;
const appWith = (dailyActionLimit?: number) =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    cmsReader: t.cms,
    now: () => now,
    ...(dailyActionLimit === undefined ? {} : { dailyActionLimit }),
  });

beforeEach(async () => {
  t = await setupActions();
  now = T0;
});
afterEach(async () => {
  await t.client.close();
});

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
async function propose(
  app: ReturnType<typeof createApp>,
  agentKey: string,
  site: string,
  key: string,
) {
  const w = await json(
    await call(app, "POST", "/v1/workflows", agentKey, { site_id: site }, `w-${key}`),
  );
  return call(
    app,
    "POST",
    "/v1/actions",
    agentKey,
    {
      workflow_id: w.workflow_id,
      title: "Title",
      content: "Body",
      expires_at: new Date(now.getTime() + HOUR).toISOString(),
    },
    key,
  );
}
const count = async (org: string) =>
  (await t.db.select().from(actions).where(eq(actions.orgId, org))).length;
const used = async (org: string) =>
  (await t.db.select().from(orgDailyUsage).where(eq(orgDailyUsage.orgId, org))).reduce(
    (sum, r) => sum + r.actions,
    0,
  );

describe("daily action quota on POST /v1/actions", () => {
  it("answers 429 quota_exceeded with Retry-After from the database clock, and writes nothing", async () => {
    const app = appWith(2);
    const a = await t.agentKey(t.A);
    expect((await propose(app, a, t.A.sites[0], "k1")).status).toBe(201);
    expect((await propose(app, a, t.A.sites[1], "k2")).status).toBe(201);
    const before = Date.now();
    const full = await propose(app, a, t.A.sites[0], "k3");
    const after = Date.now();
    expect(full.status).toBe(429);
    expect(full.headers.get("content-type")).toBe(PROBLEM_CONTENT_TYPE);
    // Seconds to the next UTC midnight of the real (database) clock, not of the route's fake
    // clock (2027): between what the clock said just before and just after the request.
    const toMidnight = (ms: number) => Math.ceil((Math.ceil((ms + 1) / DAY) * DAY - ms) / 1000);
    const retry = Number(full.headers.get("retry-after"));
    expect(Number.isInteger(retry)).toBe(true);
    expect(retry).toBeGreaterThanOrEqual(Math.min(toMidnight(after), toMidnight(before)) - 1);
    expect(retry).toBeLessThanOrEqual(Math.max(toMidnight(after), toMidnight(before)) + 1);
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(86_400);
    const body = await json(full);
    expect(body).toMatchObject({ code: "quota_exceeded", status: 429, retryable: true });
    expect(JSON.stringify(body)).not.toContain(t.A.org);
    expect([await count(t.A.org), await used(t.A.org)]).toEqual([2, 2]);
  });

  it("answers a retryable 503, not a 500, when the reset time cannot be read; nothing is written", async () => {
    // Only the read of the reset time fails (the one top-level statement with date_trunc).
    const errors: string[] = [];
    const db = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop !== "execute") return Reflect.get(target, prop, receiver) as unknown;
        return (query: unknown) =>
          JSON.stringify(query).includes("date_trunc")
            ? Promise.reject(new Error("connection lost"))
            : target.execute(query as Parameters<typeof target.execute>[0]);
      },
    });
    const app = createApp({
      db,
      apiKey: { pepper: PEPPER },
      logger: { error: (m) => errors.push(m) },
      cmsReader: t.cms,
      now: () => now,
      dailyActionLimit: 1,
    });
    const [a, b] = [await t.agentKey(t.A), await t.agentKey(t.B)];
    expect((await propose(app, a, t.A.sites[0], "k1")).status).toBe(201);
    const full = await propose(app, a, t.A.sites[1], "k2");
    expect(full.status).toBe(503);
    expect(await json(full)).toMatchObject({ code: "service_unavailable", retryable: true });
    expect(errors).toEqual(["quota reset time unreadable"]);
    expect([await count(t.A.org), await used(t.A.org)]).toEqual([1, 1]);
    // Tenant B is not at its quota and is served as usual.
    expect((await propose(app, b, t.B.sites[0], "k3")).status).toBe(201);
  });

  it("a replay is answered 200 with the same action at a full quota, and costs nothing", async () => {
    const app = appWith(1);
    const a = await t.agentKey(t.A);
    const first = await propose(app, a, t.A.sites[0], "k1");
    expect(first.status).toBe(201);
    const id = (await json(first)).action_id;
    const w = await json(
      await call(app, "POST", "/v1/workflows", a, { site_id: t.A.sites[0] }, "w-k1"),
    );
    const again = await call(
      app,
      "POST",
      "/v1/actions",
      a,
      {
        workflow_id: w.workflow_id,
        title: "Title",
        content: "Body",
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      "k1",
    );
    expect(again.status).toBe(200);
    expect((await json(again)).action_id).toBe(id);
    expect([await count(t.A.org), await used(t.A.org)]).toEqual([1, 1]);
  });

  it("one tenant's full quota does not touch the other tenant; a refused body costs nothing", async () => {
    const app = appWith(1);
    const a = await t.agentKey(t.A);
    const b = await t.agentKey(t.B);
    expect((await propose(app, a, t.A.sites[0], "k1")).status).toBe(201);
    expect((await propose(app, a, t.A.sites[1], "k2")).status).toBe(429);
    // B: a body that fails validation, then another tenant's workflow, then a real proposal.
    const bad = await call(app, "POST", "/v1/actions", b, { workflow_id: "nope" }, "b0");
    expect(bad.status).toBe(400);
    const wa = await json(
      await call(app, "POST", "/v1/workflows", a, { site_id: t.A.sites[1] }, "w-x"),
    );
    const foreign = await call(
      app,
      "POST",
      "/v1/actions",
      b,
      {
        workflow_id: wa.workflow_id,
        title: "T",
        content: "B",
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      "b1",
    );
    expect(foreign.status).toBe(404);
    expect(await used(t.B.org)).toBe(0);
    expect((await propose(app, b, t.B.sites[0], "b2")).status).toBe(201);
    expect([await used(t.A.org), await used(t.B.org)]).toEqual([1, 1]);
  });

  it("the default is the ADR's 100, never 'no quota'; a wrong setting stops the app at start", async () => {
    expect(DEFAULT_DAILY_ACTIONS).toBe(100);
    const app = appWith();
    const a = await t.agentKey(t.A);
    expect((await propose(app, a, t.A.sites[0], "k1")).status).toBe(201);
    expect(await used(t.A.org)).toBe(1);
    for (const bad of [-1, 1.5, Number.NaN, 1_000_001])
      expect(() => appWith(bad)).toThrow(/dailyActionLimit/);
    expect((await propose(appWith(0), a, t.A.sites[1], "k2")).status).toBe(429);
  });
});
