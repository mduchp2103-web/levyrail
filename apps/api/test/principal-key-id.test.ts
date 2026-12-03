// Issue #453: the principal of a dashboard session has no API key. Its `keyId` is null, never an
// empty string, so a uuid column that references `api_keys` takes it as it is; a key's principal
// carries its own key id. Two tenants: A's session and B's key, each sees only its own org.
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Env, requireScope } from "../src/auth.js";
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { PEPPER, setupActions } from "./actions-harness.js";

const SECRET = "s".repeat(40);
let t: Awaited<ReturnType<typeof setupActions>>;

beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

/** A person of the org with a live session; returns the Cookie header. */
async function sessionCookie(org: string, name: string): Promise<string> {
  const [user, person, id] = [randomUUID(), randomUUID(), randomUUID()];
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

describe("the principal's key id (issue #453)", () => {
  it("is null for a session and the key's own id for an API key", async () => {
    const deps = { db: t.db, apiKey: { pepper: PEPPER }, session: { sessionSecret: SECRET } };
    const app = new Hono<Env>().get("/who", requireScope(deps, "actions:read"), (c) => {
      const { orgId, keyId } = c.get("auth");
      return c.json({ orgId, keyId });
    });

    const bySession = await app.request("/who", {
      headers: { Cookie: await sessionCookie(t.A.org, "ann") },
    });
    expect(bySession.status).toBe(200);
    expect(await bySession.json()).toEqual({ orgId: t.A.org, keyId: null });

    const key = await t.agentKey(t.B);
    const byKey = await app.request("/who", { headers: { Authorization: `Bearer ${key}` } });
    expect(byKey.status).toBe(200);
    const body = (await byKey.json()) as { orgId: string; keyId: string | null };
    expect(body.orgId).toBe(t.B.org);
    const rows = await t.db.execute(
      sql`select id from api_keys where org_id = ${t.B.org}::uuid and id = ${body.keyId}::uuid`,
    );
    expect((rows as { rows: unknown[] }).rows).toHaveLength(1);
  });
});
