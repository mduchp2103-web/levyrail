// ADR-005 §2.3, §2.5, §2.12, §5.3, §5.4, §5.7: a dashboard session as the credential of the
// action routes, and the per-credential rate limit. PGlite, all migrations.
// Two tenants (A and B, two sites each): everything a session of A does is tried against B.
import { randomUUID } from "node:crypto";
import { approvals } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../../src/auth/session-cookie.js";
import { createApp } from "../../src/index.js";
import { PEPPER, T0, call, setupActions } from "../actions-harness.js";
import { awaitSafeWindow } from "./window-guard.js";

const SECRET = "s".repeat(40);
let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
interface Signed {
  id: string;
  cookie: string;
  csrf: string;
  user: string;
}
let a: Signed;
let b: Signed;

/** A new approver of the org with a person and a session, inserted as the owner. */
async function signIn(org: string, name: string): Promise<Signed> {
  const user = randomUUID();
  const person = randomUUID();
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
    id,
    cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
    csrf: csrfToken(SECRET, id),
    user,
  };
}

const build = (rateLimit?: { keyPerMinute: number }) =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    cmsReader: t.cms,
    now: () => T0,
    session: { sessionSecret: SECRET },
    ...(rateLimit === undefined
      ? {}
      : {
          rateLimit: {
            ipHashKey: "k".repeat(32),
            socketAddress: () => "203.0.113.7",
            ipPerMinute: 10_000,
            keyPerMinute: rateLimit.keyPerMinute,
          },
        }),
  });

beforeEach(async () => {
  t = await setupActions();
  await awaitSafeWindow();
  app = build();
  a = await signIn(t.A.org, "ann");
  b = await signIn(t.B.org, "bob");
});
afterEach(async () => {
  await t.client.close();
});

/** Tenant A's agent proposes one action through the API; returns its id and snapshot hash. */
async function proposed(site = t.A.sites[0]): Promise<{ id: string; hash: string }> {
  const agent = await t.agentKey(t.A);
  const w = (await (
    await call(app, "POST", "/v1/workflows", agent, { site_id: site }, `w-${site}`)
  ).json()) as { workflow_id: string };
  const res = await call(
    app,
    "POST",
    "/v1/actions",
    agent,
    {
      workflow_id: w.workflow_id,
      title: "Title",
      content: "Body",
      expires_at: new Date(T0.getTime() + 3_600_000).toISOString(),
    },
    `a-${site}`,
  );
  const body = (await res.json()) as { action_id: string; snapshot_hash: string };
  expect(res.status).toBe(201);
  return { id: body.action_id, hash: body.snapshot_hash };
}
const withSession = (
  s: Signed,
  method: string,
  path: string,
  body?: unknown,
  csrf?: string | null,
) =>
  app.request(path, {
    method,
    headers: {
      Cookie: s.cookie,
      "Content-Type": "application/json",
      ...(csrf === null ? {} : method === "GET" ? {} : { "X-CSRF-Token": csrf ?? s.csrf }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const code = async (r: Response) => ((await r.json()) as { code?: string }).code;

describe("a session on the action routes", () => {
  it("reads its own org's action and receipt; another tenant's session gets the generic 404", async () => {
    const act = await proposed();
    expect((await withSession(a, "GET", `/v1/actions/${act.id}`)).status).toBe(200);
    expect((await withSession(a, "GET", `/v1/actions/${act.id}/receipt`)).status).toBe(200);
    const foreign = await withSession(b, "GET", `/v1/actions/${act.id}`);
    const missing = await withSession(b, "GET", `/v1/actions/${randomUUID()}`);
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).toBe(await missing.text());
  });

  it("approves the displayed snapshot as its user; needs this session's CSRF token", async () => {
    const act = await proposed();
    const path = `/v1/approvals/${act.id}/decision`;
    const body = { decision: "approve", snapshot_hash: act.hash };
    for (const csrf of [null, "wrong", b.csrf]) {
      const res = await withSession(a, "POST", path, body, csrf);
      expect(res.status).toBe(403);
      expect(await code(res)).toBe("csrf_failed");
    }
    expect(await t.db.select().from(approvals)).toEqual([]);
    const ok = await withSession(a, "POST", path, body);
    expect(ok.status).toBe(201);
    const stored = await t.db.select().from(approvals);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.approverUserId).toBe(a.user); // the approver is the session's user
    expect(stored[0]?.snapshotHash).toBe(act.hash);
  });

  it("a session of tenant B cannot decide or cancel tenant A's action", async () => {
    const act = await proposed();
    const decide = await withSession(b, "POST", `/v1/approvals/${act.id}/decision`, {
      decision: "approve",
      snapshot_hash: act.hash,
    });
    expect(decide.status).toBe(404);
    const cancel = await withSession(b, "POST", `/v1/actions/${act.id}/cancel`, {});
    expect(cancel.status).toBe(404);
    expect(await t.db.select().from(approvals)).toEqual([]);
  });

  it("a session cancels its own org's action (approvals:decide), CSRF needed", async () => {
    const act = await proposed();
    const path = `/v1/actions/${act.id}/cancel`;
    expect((await withSession(a, "POST", path, {}, null)).status).toBe(403);
    const ok = await withSession(a, "POST", path, {});
    expect(ok.status).toBe(200);
    const read = (await (await withSession(a, "GET", `/v1/actions/${act.id}`)).json()) as {
      status: { authorization: string };
    };
    expect(read.status.authorization).toBe("CANCELLED");
  });

  it("is a person, not an agent: agent-only routes refuse it", async () => {
    const res = await withSession(a, "POST", "/v1/workflows", { site_id: t.A.sites[0] });
    expect(res.status).toBe(403);
    expect(await code(res)).toBe("forbidden_scope");
  });

  it("a cookie that is not a live session is 401 with cleared cookies, never 'no credential'", async () => {
    const act = await proposed();
    for (const cookie of [`${SESSION_COOKIE}=a.b.c`, `${a.cookie}; ${b.cookie}`]) {
      const res = await app.request(`/v1/actions/${act.id}`, { headers: { Cookie: cookie } });
      expect(res.status).toBe(401);
      expect(res.headers.getSetCookie().filter((c) => /Max-Age=0/.test(c))).toHaveLength(2);
    }
    await app.request("/v1/session", {
      method: "DELETE",
      headers: { Cookie: a.cookie, "X-CSRF-Token": a.csrf },
    });
    // Signed out: refused on the very next request.
    expect((await withSession(a, "GET", `/v1/actions/${act.id}`)).status).toBe(401);
  });

  it("a cookie together with an API key is 400, whichever of them is valid", async () => {
    const act = await proposed();
    const key = await t.humanKey(t.A);
    for (const cookie of [a.cookie, `${SESSION_COOKIE}=a.b.c`]) {
      const res = await app.request(`/v1/actions/${act.id}`, {
        headers: { Cookie: cookie, Authorization: `Bearer ${key}` },
      });
      expect(res.status).toBe(400);
      expect(await code(res)).toBe("ambiguous_credentials");
    }
    // A key alone still works exactly as before; no cookie and no key is the Bearer 401.
    expect((await call(app, "GET", `/v1/actions/${act.id}`, key)).status).toBe(200);
    const none = await app.request(`/v1/actions/${act.id}`);
    expect(none.status).toBe(401);
    expect(none.headers.get("WWW-Authenticate")).toBe("Bearer");
  });
});

describe("per-credential rate limit", () => {
  it("each key and each session has its own counter; over it → 429 before the route", async () => {
    app = build({ keyPerMinute: 3 });
    const act = await proposed(); // 2 requests of A's agent key
    const human = await t.humanKey(t.A);
    const path = `/v1/actions/${act.id}`;
    for (let i = 0; i < 3; i++) {
      const res = await call(app, "GET", path, human);
      expect(res.status).toBe(200);
      expect(res.headers.get("RateLimit-Limit")).toBe("3"); // the key's bucket, not the IP's
    }
    const refused = await call(app, "GET", path, human);
    expect(refused.status).toBe(429);
    expect(await code(refused)).toBe("rate_limited");
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    // Other credentials from the same IP are not affected: A's session, B's session, B's key.
    expect((await withSession(a, "GET", path)).status).toBe(200);
    expect((await withSession(b, "GET", path)).status).toBe(404);
    expect((await call(app, "GET", path, await t.humanKey(t.B))).status).toBe(404);
    // And the session has its own limit.
    for (let i = 0; i < 2; i++) await withSession(a, "GET", path);
    expect((await withSession(a, "GET", path)).status).toBe(429);
    const buckets: unknown = await t.db.execute(sql`select bucket from rate_limit_buckets`);
    const classes = (buckets as { rows: { bucket: string }[] }).rows.map(
      (r) => r.bucket.split(":")[0],
    );
    expect([...new Set(classes)].sort()).toEqual(["ip", "key", "session"]);
  });

  it("a wrong key is refused by authentication and costs no per-key counter", async () => {
    app = build({ keyPerMinute: 1 });
    for (let i = 0; i < 3; i++)
      expect(
        (await call(app, "GET", `/v1/actions/${randomUUID()}`, "lr_test_abcd1234_x")).status,
      ).toBe(401);
    const buckets: unknown = await t.db.execute(
      sql`select bucket from rate_limit_buckets where bucket like 'key:%'`,
    );
    expect((buckets as { rows: unknown[] }).rows).toHaveLength(0);
  });
});

describe("per-credential counter that cannot answer (ADR-005 §2.5: fail closed)", () => {
  /** A database whose `rate_limit_hit` fails or is slow for key and session buckets only. */
  const failing = (mode: "error" | "slow") => {
    const isCredentialBucket = (q: unknown): boolean =>
      /"(key|session):/.test(JSON.stringify((q as { queryChunks?: unknown }).queryChunks ?? []));
    return new Proxy(t.db, {
      get(target, prop) {
        const value = Reflect.get(target, prop) as unknown;
        if (typeof value !== "function") return value;
        const bound = (value as (...a: unknown[]) => unknown).bind(target);
        if (prop !== "execute") return bound;
        return (q: unknown) =>
          isCredentialBucket(q)
            ? mode === "error"
              ? Promise.reject(new Error("connect postgres://u:pw-canary@db/x"))
              : new Promise((resolve, reject) => {
                  setTimeout(() => {
                    (bound(q) as Promise<unknown>).then(resolve, reject);
                  }, 150);
                })
            : bound(q);
      },
    });
  };
  const withBroken = (mode: "error" | "slow", logged: string[]) =>
    createApp({
      db: failing(mode),
      apiKey: { pepper: PEPPER },
      cmsReader: t.cms,
      now: () => T0,
      session: { sessionSecret: SECRET },
      logger: { error: (m) => logged.push(m) },
      rateLimit: {
        ipHashKey: "k".repeat(32),
        socketAddress: () => "203.0.113.7",
        ipPerMinute: 10_000,
        hitTimeoutMs: 30,
      },
    });

  it.each(["error", "slow"] as const)(
    "a %s counter is 503 for a session and for a key; the route does not run",
    async (mode) => {
      const act = await proposed();
      const human = await t.humanKey(t.A);
      const logged: string[] = [];
      const broken = withBroken(mode, logged);
      const body = { decision: "approve", snapshot_hash: act.hash };
      const path = `/v1/approvals/${act.id}/decision`;
      const viaSession = await broken.request(path, {
        method: "POST",
        headers: { Cookie: a.cookie, "X-CSRF-Token": a.csrf, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const viaKey = await broken.request(path, {
        method: "POST",
        headers: { Authorization: `Bearer ${human}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      for (const res of [viaSession, viaKey]) {
        expect(res.status).toBe(503);
        expect(await code(res)).toBe("service_unavailable");
        expect(res.headers.get("Retry-After")).toBe("5");
      }
      await new Promise((r) => setTimeout(r, 300)); // a late counter must not let the route run
      expect(await t.db.select().from(approvals)).toEqual([]);
      expect(logged.join()).toMatch(
        new RegExp(`credential counter ${mode === "error" ? "error" : "late"}`),
      );
      expect(logged.join()).not.toMatch(/canary|postgres/);
    },
  );
});
