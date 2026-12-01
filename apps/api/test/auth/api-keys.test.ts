// ADR-005 §2.9: self-service API keys, session only. PGlite, all migrations.
// Tenants: agency P, its client A, and an unrelated B (two sites each). Everything a session of
// one org does is tried against the others.
import { randomUUID } from "node:crypto";
import { CreateApiKeyResponse } from "@levyrail/contracts/api";
import { apiKeys, authEvents, verifyApiKey } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../../src/auth/session-cookie.js";
import { HUMAN_KEY_SCOPES, databaseClock } from "../../src/auth/api-keys.js";
import { SESSION_SCOPES } from "../../src/auth.js";
import { createApp } from "../../src/index.js";
import { PEPPER, T0, call, setupActions } from "../actions-harness.js";

const SECRET = "s".repeat(40);
let t: Awaited<ReturnType<typeof setupActions>>;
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
  return {
    cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
    csrf: csrfToken(SECRET, id),
    user,
    org,
  };
}

const build = (maxLiveKeys?: number, mode?: "live") =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER, ...(mode === undefined ? {} : { mode }) },
    cmsReader: t.cms,
    now: () => T0,
    session: { sessionSecret: SECRET },
    ...(maxLiveKeys === undefined ? {} : { maxLiveKeys }),
  });

beforeEach(async () => {
  t = await setupActions();
  app = build();
  p = await signIn(t.P.org, "pat");
  a = await signIn(t.A.org, "ann");
  b = await signIn(t.B.org, "bob");
});
afterEach(async () => {
  await t.client.close();
});

const req = (
  s: Signed,
  method: string,
  path: string,
  body?: unknown,
  csrf: string | null = s.csrf,
) =>
  app.request(path, {
    method,
    headers: {
      Cookie: s.cookie,
      ...(csrf === null ? {} : { "X-CSRF-Token": csrf }),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
interface Key {
  id: string;
  prefix: string;
  kind: string;
  agent_name?: string;
  scopes: string[];
  created_at: string;
  revoked_at: string | null;
  key?: string;
}
const create = async (s: Signed, name: string) => {
  const res = await req(s, "POST", "/v1/api-keys", { kind: "agent", agent_name: name });
  expect(res.status).toBe(201);
  return (await res.json()) as Key;
};
const list = async (s: Signed, query = "") =>
  (await (await req(s, "GET", `/v1/api-keys${query}`)).json()) as {
    data: Key[];
    next_cursor: string | null;
  };
const code = async (r: Response) => ((await r.json()) as { code?: string }).code;

describe("POST /v1/api-keys", () => {
  it("creates an agent key of the session's org, shown once, recorded with its creator", async () => {
    const res = await req(a, "POST", "/v1/api-keys", { kind: "agent", agent_name: "writer-1" });
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const key = (await res.json()) as Key;
    expect(key).toMatchObject({
      kind: "agent",
      agent_name: "writer-1",
      scopes: ["actions:write", "actions:read", "receipts:read"],
      revoked_at: null,
    });
    expect(key.key).toMatch(/^lr_test_[0-9a-z]{8}_[A-Za-z0-9_-]{43}$/);
    expect(key.key?.startsWith(`${key.prefix}_`)).toBe(true);
    const [row] = await t.db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(row).toMatchObject({ orgId: a.org, createdByUserId: a.user, userId: null });
    // Only the HMAC is stored, and the listing never carries the secret or the hash.
    const secret = (key.key ?? "").slice(17); // after `lr_test_xxxxxxxx_`
    expect(secret).toHaveLength(43);
    expect(JSON.stringify(row)).not.toContain(secret);
    const listed = JSON.stringify(await list(a));
    expect(listed).not.toContain(secret);
    expect(listed).not.toContain(row?.secretHash ?? "x");
    // The audit row names the person, in the key's org (written by the database).
    const events = await t.db.select().from(authEvents).where(eq(authEvents.apiKeyId, key.id));
    expect(events).toMatchObject([{ kind: "api_key_created", orgId: a.org, userId: a.user }]);
    // The key works at once, as an agent key of A.
    expect((await call(app, "GET", `/v1/actions/${randomUUID()}`, key.key ?? "")).status).toBe(404);
  });

  it("the same agent name gives the same agent; another org's same name is another agent", async () => {
    const k1 = await create(a, "writer");
    const k2 = await create(a, "writer");
    const k3 = await create(b, "writer");
    const agentOf = async (id: string) =>
      (await t.db.select().from(apiKeys).where(eq(apiKeys.id, id)))[0]?.agentId;
    expect(await agentOf(k1.id)).toBe(await agentOf(k2.id));
    expect(await agentOf(k3.id)).not.toBe(await agentOf(k1.id));
    expect(k1.key).not.toBe(k2.key);
  });

  it("production mode mints lr_live_ keys", async () => {
    app = build(undefined, "live");
    expect((await create(a, "writer")).prefix).toMatch(/^lr_live_/);
  });

  it("the limit counts live keys of the org only: one over → 409, a revoked key frees a place", async () => {
    app = build(2);
    const first = await create(a, "w1");
    await create(a, "w2");
    const over = await req(a, "POST", "/v1/api-keys", { kind: "agent", agent_name: "w3" });
    expect(over.status).toBe(409);
    expect(await code(over)).toBe("key_limit_reached");
    expect((await list(a)).data.map((k) => k.agent_name)).not.toContain("w3");
    // The refused request left nothing behind: no agent of that name either.
    const agents: unknown = await t.db.execute(
      sql`select name from action_agents where org_id = ${a.org}::uuid and name = 'w3'`,
    );
    expect((agents as { rows: unknown[] }).rows).toEqual([]);
    // Tenant B has its own count.
    await create(b, "w1");
    expect((await req(a, "POST", `/v1/api-keys/${first.id}/revoke`)).status).toBe(200);
    await create(a, "w3");
  });

  it("refuses a body that names anything but its own fields; nothing is created", async () => {
    const bad: unknown[] = [
      { kind: "agent" },
      { kind: "agent", agent_name: "" },
      { kind: "agent", agent_name: "has space" },
      { kind: "agent", agent_name: "x".repeat(64) },
      { kind: "agent", agent_name: "w", org_id: b.org },
      { kind: "agent", agent_name: "w", scopes: ["approvals:decide"] },
      { kind: "agent", agent_name: "w", user_id: b.user },
      { kind: "robot", agent_name: "w" },
      { kind: "human", user_id: b.user },
      ["agent"],
      "{not json",
      JSON.stringify({ kind: "agent", agent_name: "w", pad: "x".repeat(2000) }),
    ];
    const before = (await t.db.select().from(apiKeys)).length;
    for (const body of bad) {
      const res = await req(a, "POST", "/v1/api-keys", body);
      expect(res.status).toBe(400);
      expect(await code(res)).toBe("validation_failed");
    }
    const form = await app.request("/v1/api-keys", {
      method: "POST",
      headers: {
        Cookie: a.cookie,
        "X-CSRF-Token": a.csrf,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "kind=agent&agent_name=w",
    });
    expect(form.status).toBe(400);
    expect((await t.db.select().from(apiKeys)).length).toBe(before);
  });

  // ADR-005 §2.9 and §8 item 5: the human scopes are in the database since migration 0036, so the
  // interim answer ("a human key cannot be created yet": 400) is over. Replaces that case and the
  // `it.todo` below it, which named exactly this behaviour.
  const HUMAN_SCOPES = [
    "actions:read",
    "approvals:decide",
    "kill_switch:write",
    "policies:write",
    "receipts:read",
  ];
  const createHuman = async (s: Signed) => {
    const res = await req(s, "POST", "/v1/api-keys", { kind: "human" });
    expect(res.status).toBe(201);
    return (await res.json()) as Key & { user: { id: string; display_name: string } };
  };

  it("a human key belongs to the session's user and has the five human scopes; the secret is shown once", async () => {
    // A second user in the same org: the key is the session's user's, not "a user of the org".
    const colleague = await signIn(a.org, "colin");
    const key = await createHuman(a);
    expect(key.kind).toBe("human");
    expect(key.user.id).toBe(a.user);
    expect([...key.scopes].sort()).toEqual(HUMAN_SCOPES);
    // The public contract (its own list of human scopes) accepts the answer as published.
    expect(CreateApiKeyResponse.safeParse(key).success).toBe(true);
    expect(key.key).toMatch(/^lr_test_/);
    const row = (await t.db.select().from(apiKeys).where(eq(apiKeys.id, key.id)))[0];
    expect(row).toMatchObject({ orgId: a.org, userId: a.user, agentId: null });
    expect((await createHuman(colleague)).user.id).toBe(colleague.user);
    expect(key.user.id).not.toBe(colleague.user);
    // Never again: not in the list, not as a hash.
    const listed = JSON.stringify(await list(a));
    expect(listed).not.toContain((key.key ?? "x").slice(17));
    expect(listed).not.toContain(row?.secretHash ?? "x");
    expect((await list(a)).data.find((k) => k.id === key.id)?.kind).toBe("human");
    // The audit row names the person, in the key's org (written by the database).
    const events = await t.db.select().from(authEvents).where(eq(authEvents.apiKeyId, key.id));
    expect(events).toMatchObject([{ kind: "api_key_created", orgId: a.org, userId: a.user }]);
    // The key is that person's: it verifies as the user of A, with those scopes, nowhere else.
    const verified = await verifyApiKey(t.db, key.key ?? "", { pepper: PEPPER });
    expect(verified).toMatchObject({ orgId: a.org, userId: a.user });
    expect([...verified.scopes].sort()).toEqual(HUMAN_SCOPES);
  });

  it("two tenants: each session gets a key of its own org and user; the other's list does not show it", async () => {
    const ka = await createHuman(a);
    const kb = await createHuman(b);
    expect(ka.user.id).toBe(a.user);
    expect(kb.user.id).toBe(b.user);
    expect((await list(a)).data.map((k) => k.id)).toContain(ka.id);
    expect(JSON.stringify(await list(a))).not.toContain(kb.id);
    expect(JSON.stringify(await list(b))).not.toContain(ka.id);
    const rows = await t.db.select().from(apiKeys).where(eq(apiKeys.userId, b.user));
    expect(rows.map((r) => r.orgId)).toEqual([b.org]);
  });

  it("a human key counts toward the limit of live keys, and a revoked one frees the place", async () => {
    app = build(2);
    const first = await createHuman(a);
    await create(a, "writer");
    const third = await req(a, "POST", "/v1/api-keys", { kind: "human" });
    expect(third.status).toBe(409);
    expect(await code(third)).toBe("key_limit_reached");
    expect((await req(a, "POST", `/v1/api-keys/${first.id}/revoke`)).status).toBe(200);
    expect((await req(a, "POST", "/v1/api-keys", { kind: "human" })).status).toBe(201);
  });

  it("a human key body names nothing else: scopes, an org, a user or an agent are refused, nothing is created", async () => {
    const before = (await t.db.select().from(apiKeys)).length;
    for (const body of [
      { kind: "human", scopes: ["actions:write"] },
      { kind: "human", org_id: b.org },
      { kind: "human", user_id: b.user },
      { kind: "human", agent_name: "w" },
    ]) {
      const res = await req(a, "POST", "/v1/api-keys", body);
      expect(res.status).toBe(400);
      expect(await code(res)).toBe("validation_failed");
    }
    expect((await t.db.select().from(apiKeys)).length).toBe(before);
  });

  it("a session is a human principal of its user: it has every scope a human key has (ADR-005 §2.3)", () => {
    expect([...SESSION_SCOPES].sort()).toEqual(HUMAN_SCOPES);
    expect([...HUMAN_KEY_SCOPES].sort()).toEqual(HUMAN_SCOPES);
  });
});

describe("GET /v1/api-keys", () => {
  it("lists the keys of the session's org only — not a client's, not another tenant's", async () => {
    const ka = await create(a, "writer-a");
    const kb = await create(b, "writer-b");
    const human = await t.humanKey(t.A); // made by a script: listed as a human key
    const la = await list(a);
    expect(la.data.map((k) => k.id)).toContain(ka.id);
    expect(la.data.some((k) => k.kind === "human")).toBe(true);
    expect(JSON.stringify(la)).not.toContain(kb.id);
    expect(JSON.stringify(la)).not.toContain(human.slice(17));
    expect((await list(b)).data.map((k) => k.id)).toEqual([kb.id]);
    // The agency P sees its client A through row-level visibility, but not in this list.
    expect((await list(p)).data).toEqual([]);
    // And the other way: the agency's own key is in its list and not in its client's.
    const kp = await create(p, "writer-p");
    expect((await list(p)).data.map((k) => k.id)).toEqual([kp.id]);
    expect(JSON.stringify(await list(a))).not.toContain(kp.id);
    for (const k of la.data) expect(Object.keys(k)).not.toContain("key");
  });

  it("pages newest first without dropping or repeating a key; bad paging input is 400", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await create(b, `w${String(i)}`)).id);
    const seen: string[] = [];
    let query = "?limit=2";
    for (let pages = 0; pages < 5; pages++) {
      const page = await list(b, query);
      seen.push(...page.data.map((k) => k.id));
      if (page.next_cursor === null) break;
      query = `?limit=2&cursor=${page.next_cursor}`;
    }
    expect([...seen].sort()).toEqual([...ids].sort());
    expect(new Set(seen).size).toBe(5);
    // Cursors that look like timestamps to JavaScript but not to the database are 400, not 500.
    const forged = (at: string) =>
      `?cursor=${Buffer.from(`${at}|${ids[0] ?? ""}`, "utf8").toString("base64url")}`;
    for (const at of [
      "0000-01-01T00:00:00.000000Z",
      "+010000-01-01T00:00:00.000Z",
      "-000001-01-01T00:00:00.000Z",
      "2026-02-31T00:00:00.000000Z",
      "2026-11-30T00:00:00.000Z",
    ])
      expect((await req(b, "GET", `/v1/api-keys${forged(at)}`)).status).toBe(400);
    for (const q of [
      "?limit=0",
      "?limit=101",
      "?limit=1e1",
      "?cursor=%00",
      "?cursor=abc",
      "?org_id=x",
      "?limit=1&limit=2",
    ]) {
      const res = await req(b, "GET", `/v1/api-keys${q}`);
      expect(res.status).toBe(400);
    }
  });
});

describe("GET /v1/api-keys paging (independent review)", () => {
  it("keys created within one millisecond are all listed across pages", async () => {
    const made = [await create(b, "w1"), await create(b, "w2"), await create(b, "w3")];
    // The same millisecond, different microseconds (the guard trigger keeps created_at fixed).
    await t.db.execute(sql`alter table api_keys disable trigger user`);
    for (const [i, k] of made.entries())
      await t.db.execute(
        sql`update api_keys set created_at = '2026-11-30T10:00:00.123000Z'::timestamptz + ${String(i * 300)}::int * interval '1 microsecond' where id = ${k.id}::uuid`,
      );
    await t.db.execute(sql`alter table api_keys enable trigger user`);
    const seen: string[] = [];
    let query = "?limit=1";
    for (let pages = 0; pages < 4; pages++) {
      const page = await list(b, query);
      seen.push(...page.data.map((k) => k.id));
      if (page.next_cursor === null) break;
      query = `?limit=1&cursor=${page.next_cursor}`;
    }
    expect(seen).toEqual([made[2]?.id, made[1]?.id, made[0]?.id]);
  });

  it("the default page is 25 keys", async () => {
    app = build(40);
    for (let i = 0; i < 27; i++) await create(b, "w");
    const page = await list(b);
    expect(page.data).toHaveLength(25);
    expect(page.next_cursor).not.toBeNull();
  });
});

describe("POST /v1/api-keys/{id}/revoke", () => {
  it("revokes at once, records who, and answers the same body the second time", async () => {
    const key = await create(a, "writer");
    const path = `/v1/api-keys/${key.id}/revoke`;
    const first = await req(a, "POST", path);
    expect(first.status).toBe(200);
    const body = (await first.json()) as Key;
    expect(body).toMatchObject({ id: key.id, kind: "agent", agent_name: "writer" });
    // Dated by the database's clock, not the action routes' fixed test clock (T0, 2027).
    expect(Date.parse(body.revoked_at ?? "")).toBeGreaterThanOrEqual(Date.parse(body.created_at));
    expect(Math.abs(Date.parse(body.revoked_at ?? "") - Date.now())).toBeLessThan(60_000);
    expect(Object.keys(body)).not.toContain("key");
    // Immediate: the very next request with the key is 401.
    expect((await call(app, "GET", `/v1/actions/${randomUUID()}`, key.key ?? "")).status).toBe(401);
    const [row] = await t.db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(row?.revokedByUserId).toBe(a.user);
    const second = await req(a, "POST", path);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(body);
    const events = await t.db.select().from(authEvents).where(eq(authEvents.apiKeyId, key.id));
    expect(events.map((e) => [e.kind, e.userId]).sort()).toEqual([
      ["api_key_created", a.user],
      ["api_key_revoked", a.user],
    ]);
  });

  it("another tenant's, a client's and an unknown id are the same 404 and revoke nothing", async () => {
    const key = await create(a, "writer");
    const missing = await req(b, "POST", `/v1/api-keys/${randomUUID()}/revoke`);
    expect(missing.status).toBe(404);
    const expected = await missing.text();
    for (const s of [b, p]) {
      const res = await req(s, "POST", `/v1/api-keys/${key.id}/revoke`);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(expected);
    }
    expect((await req(b, "POST", "/v1/api-keys/not-a-uuid/revoke")).status).toBe(404);
    const [row] = await t.db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(row?.revokedAt).toBeNull();
  });
});

describe("session only, CSRF on all three", () => {
  const routes: [string, string, unknown][] = [
    ["GET", "/v1/api-keys", undefined],
    ["POST", "/v1/api-keys", { kind: "agent", agent_name: "w" }],
    ["POST", "/v1/api-keys", { kind: "human" }],
    ["POST", `/v1/api-keys/${randomUUID()}/revoke`, undefined],
  ];

  it("no session → 401; a key alone → 403 session_required; key and cookie → 400", async () => {
    const human = await t.humanKey(t.A);
    for (const [method, path, body] of routes) {
      expect((await app.request(path, { method })).status).toBe(401);
      const keyOnly = await call(app, method, path, human, body);
      expect(keyOnly.status).toBe(403);
      expect(await code(keyOnly)).toBe("session_required");
      const both = await app.request(path, {
        method,
        headers: { Cookie: a.cookie, Authorization: `Bearer ${human}`, "X-CSRF-Token": a.csrf },
      });
      expect(both.status).toBe(400);
      expect(await code(both)).toBe("ambiguous_credentials");
    }
  });

  it("without, with a wrong or with another session's CSRF token → 403 and nothing happens", async () => {
    const key = await create(a, "writer");
    const mine: [string, string, unknown][] = [
      ...routes.slice(0, 2),
      ["POST", `/v1/api-keys/${key.id}/revoke`, undefined],
    ];
    for (const [method, path, body] of mine)
      for (const csrf of [null, "wrong", b.csrf]) {
        const res = await req(a, method, path, body, csrf);
        expect(res.status).toBe(403);
        expect(await code(res)).toBe("csrf_failed");
      }
    const rows = await t.db.select().from(apiKeys).where(eq(apiKeys.orgId, a.org));
    expect(rows.filter((r) => r.createdByUserId !== null)).toHaveLength(1);
    expect(rows.find((r) => r.id === key.id)?.revokedAt).toBeNull();
  });

  it("the routes do not exist without the session secret", async () => {
    const bare = createApp({ db: t.db, apiKey: { pepper: PEPPER } });
    expect((await bare.request("/v1/api-keys")).status).toBe(404);
  });

  it("a limit outside 1..1000 refuses to build the app", () => {
    expect(() =>
      createApp({ db: t.db, session: { sessionSecret: SECRET }, maxLiveKeys: 0 }),
    ).toThrow(RangeError);
  });
});

describe("the revocation clock", () => {
  // C6 on #370: `clock_timestamp()::text` follows the session's DateStyle and TimeZone, and a JS
  // Date reads only the ISO form. The read must not depend on either.
  it.each([
    ["SQL, DMY", "Asia/Tokyo"],
    ["German", "America/St_Johns"],
    ["Postgres, MDY", "Asia/Kolkata"],
    ["ISO, MDY", "UTC"],
  ])("reads the same instant under DateStyle %s and TimeZone %s", async (style, zone) => {
    const { at, epochMs, beforeUs } = await t.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('datestyle', ${style}, true)`);
      await tx.execute(sql`select set_config('timezone', ${zone}, true)`);
      const before: unknown = await tx.execute(
        sql`select (extract(epoch from clock_timestamp()) * 1000000)::int8::text as us`,
      );
      const read = await databaseClock(tx);
      const now: unknown = await tx.execute(
        sql`select (extract(epoch from clock_timestamp()) * 1000)::float8 as ms`,
      );
      return {
        at: read,
        epochMs: Number((now as { rows: { ms: number }[] }).rows[0]?.ms),
        beforeUs: BigInt((before as { rows: { us: string }[] }).rows[0]?.us ?? "x"),
      };
    });
    // Rounded up to the next millisecond, read just before `epochMs`.
    expect(at.getTime() - epochMs).toBeLessThanOrEqual(1);
    expect(epochMs - at.getTime()).toBeLessThan(5_000);
    // Rounded up, never down: later than an instant the database stamped before it, to the
    // microsecond (a key's `created_at`), so a revocation is never dated before the creation.
    expect(BigInt(at.getTime()) * 1000n).toBeGreaterThan(beforeUs);
  });
});
