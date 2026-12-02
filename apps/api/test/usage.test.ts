// ADR-005 §2.10, docs/api-spec-v1.md §6.5: GET /v1/usage. PGlite, all migrations. Tenants: an
// agency P, its client A and an unrelated B (two sites each). The count of a day is moved by the
// database function `take_action_quota` (the propose route calls it); here the test calls it.
import { randomUUID } from "node:crypto";
import { UsageResponse } from "@levyrail/contracts/api";
import { takeActionQuota, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, T0, call, setupActions } from "./actions-harness.js";

const SECRET = "s".repeat(40);
let t: Awaited<ReturnType<typeof setupActions>>;
const build = (dailyActionLimit?: number) =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    cmsReader: t.cms,
    now: () => T0,
    session: { sessionSecret: SECRET },
    ...(dailyActionLimit === undefined ? {} : { dailyActionLimit }),
  });
let app: ReturnType<typeof build>;
beforeEach(async () => {
  t = await setupActions();
  app = build();
});
afterEach(async () => {
  await t.client.close();
});

/** Moves the count of `org` by `n` actions, as `n` proposals would. */
const take = async (org: string, n: number, max = 1000) => {
  for (let i = 0; i < n; i++)
    expect(await withOrg(t.db, org, (tx) => takeActionQuota(tx, max))).toBe(true);
};
const usage = async (key: string, a = app) => {
  const res = await call(a, "GET", "/v1/usage", key);
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return UsageResponse.parse(await res.json());
};
const today = () => new Date().toISOString().slice(0, 10);

/** A session of a new user of `org`, as the verify route leaves it. */
async function session(org: string, name: string): Promise<string> {
  const person = randomUUID();
  const user = randomUUID();
  const id = randomUUID();
  const { secret, secretHash } = newSessionSecret();
  await t.db.execute(
    sql`insert into people (id, email) values (${person}::uuid, ${`${name}@example.com`})`,
  );
  await t.db.execute(
    sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
  );
  await t.db.execute(sql`
    insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
           x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
  return `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`;
}

describe("GET /v1/usage", () => {
  it("a new org: nothing used, the default limit of 100, today's UTC day and the next midnight", async () => {
    const before = today();
    const u = await usage(await t.agentKey(t.A));
    expect(u.plan).toBe("free");
    expect([before, today()]).toContain(u.day);
    expect(u.actions).toMatchObject({ limit: 100, used: 0, remaining: 100 });
    expect(Date.parse(u.actions.resets_at)).toBe(Date.parse(`${u.day}T00:00:00Z`) + 86_400_000);
  });

  it("counts what the org created today: agent key, human key and session see the same numbers", async () => {
    await take(t.A.org, 3);
    const keys = [await t.agentKey(t.A), await t.humanKey(t.A)];
    for (const k of keys)
      expect((await usage(k)).actions).toMatchObject({ limit: 100, used: 3, remaining: 97 });
    const res = await app.request("/v1/usage", {
      headers: { Cookie: await session(t.A.org, "ann") },
    });
    expect(res.status).toBe(200);
    expect(UsageResponse.parse(await res.json()).actions.used).toBe(3);
  });

  it("two tenants: another org's count is not shown, nor a client's to its agency, nor the agency's to its client", async () => {
    await take(t.A.org, 4);
    await take(t.B.org, 1);
    await take(t.P.org, 2);
    expect((await usage(await t.agentKey(t.A))).actions.used).toBe(4);
    expect((await usage(await t.agentKey(t.B))).actions.used).toBe(1);
    // PGlite runs as superuser, so this shows the explicit org filter only; row-level visibility
    // (an agency's role can read its client's rows) is in usage.pg.test.ts, as the runtime role.
    expect((await usage(await t.agentKey(t.P))).actions.used).toBe(2);
  });

  it("the limit comes from the wiring and remaining never goes below 0", async () => {
    await take(t.A.org, 5);
    const u = await usage(await t.agentKey(t.A), build(3));
    expect(u.actions).toEqual({ limit: 3, used: 5, remaining: 0, resets_at: u.actions.resets_at });
    expect((await usage(await t.agentKey(t.A), build(0))).actions).toMatchObject({
      limit: 0,
      remaining: 0,
    });
  });

  it("needs a credential and the scope actions:read; an unknown query changes nothing", async () => {
    expect((await app.request("/v1/usage")).status).toBe(401);
    const wrong = await call(
      app,
      "GET",
      "/v1/usage",
      await t.key(t.A.org, ["approvals:decide"], { userId: t.A.user }),
    );
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as { code: string }).code).toBe("forbidden_scope");
    // The scope is exactly actions:read: another read scope is not enough, and it alone is.
    const receiptsOnly = await t.key(t.A.org, ["receipts:read"], { agentId: t.A.agent });
    expect((await call(app, "GET", "/v1/usage", receiptsOnly)).status).toBe(403);
    const readOnly = await t.key(t.A.org, ["actions:read"], { agentId: t.A.agent });
    expect((await usage(readOnly)).plan).toBe("free");
    const key = await t.agentKey(t.A);
    expect(await usage(key)).toEqual(
      UsageResponse.parse(await (await call(app, "GET", "/v1/usage?org_id=x", key)).json()),
    );
  });
});
