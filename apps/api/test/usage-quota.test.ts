// ADR-005 §2.10 end to end: what `POST /v1/actions` counts is what `GET /v1/usage` reports. PGlite,
// all migrations; tenants A (an agency's client) and B, two sites each. An action counts when it is
// created: a replay of the same Idempotency-Key and a refused body cost nothing; over the limit
// the proposal is 429 and the count stays at the limit.
import { UsageResponse } from "@levyrail/contracts/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
const LIMIT = 3;
const build = () =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    cmsReader: t.cms,
    now: () => T0,
    dailyActionLimit: LIMIT,
  });
let app: ReturnType<typeof build>;
beforeEach(async () => {
  t = await setupActions();
  app = build();
});
afterEach(async () => {
  await t.client.close();
});

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const body = (workflow: unknown) => ({
  workflow_id: workflow,
  title: "Title",
  content: "Body",
  expires_at: new Date(T0.getTime() + HOUR).toISOString(),
});
async function propose(
  key: string,
  site: string,
  idem: string,
  override?: Record<string, unknown>,
) {
  const w = await json(
    await call(app, "POST", "/v1/workflows", key, { site_id: site }, `w-${idem}`),
  );
  return call(app, "POST", "/v1/actions", key, { ...body(w.workflow_id), ...override }, idem);
}
const usage = async (key: string) => {
  const res = await call(app, "GET", "/v1/usage", key);
  expect(res.status).toBe(200);
  return UsageResponse.parse(await res.json()).actions;
};

describe("GET /v1/usage follows what POST /v1/actions counts", () => {
  it("each created action counts once, per org; a replay and a refused body count nothing", async () => {
    const a = await t.agentKey(t.A);
    const b = await t.agentKey(t.B);
    expect(await usage(a)).toMatchObject({ limit: LIMIT, used: 0, remaining: LIMIT });

    expect((await propose(a, t.A.sites[0], "k1")).status).toBe(201);
    expect(await usage(a)).toMatchObject({ used: 1, remaining: LIMIT - 1 });

    // The same Idempotency-Key again: answered from the stored proposal, nothing counted.
    expect((await propose(a, t.A.sites[0], "k1")).status).toBe(200);
    expect(await usage(a)).toMatchObject({ used: 1 });

    // A refused body (no title): 400, nothing counted.
    const bad = await propose(a, t.A.sites[1], "k-bad", { title: undefined });
    expect(bad.status).toBe(400);
    expect(await usage(a)).toMatchObject({ used: 1 });

    expect((await propose(a, t.A.sites[1], "k2")).status).toBe(201);
    expect(await usage(a)).toMatchObject({ used: 2, remaining: 1 });

    // Another org's count is its own: B has made nothing, and B's proposal does not move A's.
    expect(await usage(b)).toMatchObject({ used: 0, remaining: LIMIT });
    expect((await propose(b, t.B.sites[0], "kb1")).status).toBe(201);
    expect(await usage(b)).toMatchObject({ used: 1 });
    expect(await usage(a)).toMatchObject({ used: 2 });
  });

  it("at the limit the proposal is 429 and the count stays at the limit, never past it", async () => {
    const a = await t.agentKey(t.A);
    for (const [i, site] of [t.A.sites[0], t.A.sites[1], t.A.sites[0]].entries())
      expect((await propose(a, site, `k${String(i)}`)).status).toBe(201);
    expect(await usage(a)).toMatchObject({ used: LIMIT, remaining: 0 });
    const full = await propose(a, t.A.sites[1], "k-over");
    expect(full.status).toBe(429);
    expect(((await json(full)) as { code: string }).code).toBe("quota_exceeded");
    expect(await usage(a)).toMatchObject({ used: LIMIT, remaining: 0 });
    // B is not held back by A's limit.
    expect((await propose(await t.agentKey(t.B), t.B.sites[0], "kb")).status).toBe(201);
  });
});
