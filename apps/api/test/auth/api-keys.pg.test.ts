// REAL POSTGRES, the API's tenant pool running as levyrail_app (row-level security applies).
// ADR-005 §2.9 under the runtime role: an agency P, its client A, an unrelated B. PGlite runs as
// superuser and has no concurrency, so the limit under simultaneous requests is shown here.
import { randomUUID } from "node:crypto";
import { apiKeys, authEvents } from "@levyrail/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../../src/auth/session-cookie.js";
import { createApp } from "../../src/index.js";

const SECRET = "s".repeat(40);
const MAX = 4;

describePg("API key routes as the runtime role (real Postgres)", () => {
  let pg: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  interface Signed {
    cookie: string;
    csrf: string;
    user: string;
    org: string;
  }
  let p: Signed;
  let a: Signed;
  let b: Signed;

  async function signIn(org: string, name: string): Promise<Signed> {
    const person = randomUUID();
    const user = randomUUID();
    const id = randomUUID();
    const { secret, secretHash } = newSessionSecret();
    await pg.admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`${name}-${id.slice(0, 8)}@example.com`})`,
    );
    await pg.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${person}::uuid)`,
    );
    await pg.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
             t.c, t.c + interval '8 hours'
      from (select clock_timestamp() as c) t`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
      org,
    };
  }
  const req = (s: Signed, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        Cookie: s.cookie,
        "X-CSRF-Token": s.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const create = async (s: Signed, name: string) =>
    await req(s, "POST", "/v1/api-keys", { kind: "agent", agent_name: name });
  const ids = async (s: Signed) =>
    ((await (await req(s, "GET", "/v1/api-keys")).json()) as { data: { id: string }[] }).data.map(
      (k) => k.id,
    );
  const live = async (org: string) =>
    (
      await pg.admin
        .select()
        .from(apiKeys)
        .where(and(eq(apiKeys.orgId, org), isNull(apiKeys.revokedAt)))
    ).length;

  beforeAll(async () => {
    pg = await freshPostgres();
    app = createApp({
      db: pg.app,
      apiKey: { pepper: "p".repeat(40) },
      session: { sessionSecret: SECRET },
      maxLiveKeys: MAX,
    });
    const orgP = await createOrg(pg.admin, "P", "platform");
    p = await signIn(orgP, "pat");
    a = await signIn(await createOrg(pg.admin, "A", "seller", orgP), "ann");
    b = await signIn(await createOrg(pg.admin, "B", "seller"), "bob");
  }, 120_000);
  afterAll(async () => {
    await pg.close();
  });

  it("create, list and revoke work under row-level security and stay inside the session's org", async () => {
    const res = await create(a, "writer");
    expect(res.status).toBe(201);
    const key = (await res.json()) as { id: string };
    expect(await ids(a)).toEqual([key.id]);
    expect(await ids(b)).toEqual([]);
    // The agency sees its client's key through app_org_visible; these routes do not offer it.
    expect(await ids(p)).toEqual([]);
    for (const s of [b, p])
      expect((await req(s, "POST", `/v1/api-keys/${key.id}/revoke`)).status).toBe(404);
    expect(await live(a.org)).toBe(1);
    expect((await req(a, "POST", `/v1/api-keys/${key.id}/revoke`)).status).toBe(200);
    const events = await pg.admin.select().from(authEvents).where(eq(authEvents.apiKeyId, key.id));
    expect(events.map((e) => [e.kind, e.orgId, e.userId]).sort()).toEqual([
      ["api_key_created", a.org, a.user],
      ["api_key_revoked", a.org, a.user],
    ]);
    expect(await live(a.org)).toBe(0);
  });

  it("a human key is made under row-level security for the session's user only, and no other tenant sees it", async () => {
    const res = await req(a, "POST", "/v1/api-keys", { kind: "human" });
    expect(res.status).toBe(201);
    const key = (await res.json()) as { id: string; kind: string; user: { id: string } };
    expect(key.kind).toBe("human");
    expect(key.user.id).toBe(a.user);
    const [row] = await pg.admin.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(row).toMatchObject({
      orgId: a.org,
      userId: a.user,
      agentId: null,
      createdByUserId: a.user,
    });
    expect([...(row?.scopes ?? [])].sort()).toEqual([
      "actions:read",
      "approvals:decide",
      "kill_switch:write",
      "policies:write",
      "receipts:read",
    ]);
    // Two tenants: B, the agency P and a revoke from either find nothing (the same 404).
    expect(await ids(b)).toEqual([]);
    expect(await ids(p)).toEqual([]);
    for (const s of [b, p])
      expect((await req(s, "POST", `/v1/api-keys/${key.id}/revoke`)).status).toBe(404);
    // B's session makes its own human key for its own user, never A's.
    const other = (await (await req(b, "POST", "/v1/api-keys", { kind: "human" })).json()) as {
      id: string;
      user: { id: string };
    };
    expect(other.user.id).toBe(b.user);
    const [orow] = await pg.admin.select().from(apiKeys).where(eq(apiKeys.id, other.id));
    expect(orow).toMatchObject({ orgId: b.org, userId: b.user });
    // A's list holds A's keys only (the revoked key of the case before stays listed).
    expect(await ids(a)).toContain(key.id);
    expect(await ids(a)).not.toContain(other.id);
    // Leave the counts as they were for the next cases.
    expect((await req(a, "POST", `/v1/api-keys/${key.id}/revoke`)).status).toBe(200);
    expect((await req(b, "POST", `/v1/api-keys/${other.id}/revoke`)).status).toBe(200);
  });

  it("simultaneous creates never pass the limit, and another tenant is not counted", async () => {
    expect((await create(a, "other-tenant")).status).toBe(201);
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_, i) => create(b, `w${String(i % 3)}`)),
    );
    const statuses = answers.map((r) => r.status).sort();
    expect(statuses).toEqual([
      ...Array.from({ length: MAX }, () => 201),
      ...Array.from({ length: 12 - MAX }, () => 409),
    ]);
    expect(await live(b.org)).toBe(MAX);
    // Every key the route made names its creator (review of #344).
    const made = await pg.admin.select().from(apiKeys).where(eq(apiKeys.orgId, b.org));
    expect(made.every((k) => k.createdByUserId === b.user)).toBe(true);
    expect((await create(b, "one-more")).status).toBe(409);
    // Refused creates left no agent behind: w0, w1, w2 at most, never "one-more".
    const agents: unknown = await pg.admin.execute(
      sql`select name from action_agents where org_id = ${b.org}::uuid order by name`,
    );
    const names = (agents as { rows: { name: string }[] }).rows.map((r) => r.name);
    expect(names).not.toContain("one-more");
    expect(names.every((n) => ["w0", "w1", "w2"].includes(n))).toBe(true);
  });
});
