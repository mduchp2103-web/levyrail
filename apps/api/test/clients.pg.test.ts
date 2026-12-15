// REAL POSTGRES, ADR-005 §12 / ADR-005a §8: `GET /v1/clients`, `POST /v1/clients`,
// `POST /v1/session/client` over `dbClientsStore` (migration 0089; list on the app pool, switch and
// add on the levyrail_auth pool). Two accounts A and B, each made by a real first sign-in, two
// clients each, two sites per client. What is proved: the session is the only tenant input, a
// client of another account is the same 404 as an unknown id, a switch replaces the session (old
// cookie 401, old expiry kept, event appended), an add is idempotent and capped, and the list
// never names another account's client.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cmsSites, createMagicLink, signInWithMagicLink, type Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import * as schema from "../../../packages/db/src/schema.js";
import { FakeEmailSender } from "../src/auth/email-sender.js";
import { fakeHumanCheck } from "../src/auth/human-check.js";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { dbClientsStore } from "../src/db-clients-store.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const IP_KEY = "k".repeat(40);
const BUDGET = 5_000_000n;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

interface Signed {
  id: string;
  cookie: string;
  csrf: string;
}
interface Account {
  account: string;
  c1: string;
  s: Signed;
}
const sealed = (id: string, secret: string): Signed => ({
  id,
  cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
  csrf: csrfToken(SECRET, id),
});

describePg("the client routes over dbClientsStore (ADR-005 §12, real Postgres)", () => {
  let pgx: FreshPostgres;
  let authPool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 10 });
    // Idle clients are terminated when the test database is dropped; that is expected.
    authPool.on("error", () => undefined);
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    const authDb = drizzle(authPool, { schema }) as unknown as Db;
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      rateLimit: {
        ipHashKey: IP_KEY,
        socketAddress: () => "203.0.113.7",
        ipPerMinute: 10_000,
        keyPerMinute: 10_000,
      },
      auth: {
        authDb,
        limitDb: pgx.app,
        humanCheck: fakeHumanCheck(),
        emailSender: new FakeEmailSender(),
        ipHashKey: IP_KEY,
        appOrigin: "https://app.example.com",
        verify: { signupsPerIpDay: 1000, freeBudgetMicros: BUDGET },
      },
      clients: dbClientsStore(pgx.app, authDb),
      maxClients: 3,
      clientsPerHour: 1000,
    });
    (globalThis as { __authDb?: Db }).__authDb = authDb;
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const send = (method: string, path: string, s: Signed, body?: unknown, key?: string) =>
    app.request(path, {
      method,
      headers: {
        Cookie: s.cookie,
        "X-CSRF-Token": s.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(key === undefined ? {} : { "Idempotency-Key": `"${key}"` }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const list = async (s: Signed) => {
    const r = await send("GET", "/v1/clients", s);
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const names = (b: Record<string, unknown>) =>
    ((b.clients ?? []) as { name: string; current: boolean; id: string }[]).map((c) => c.name);
  const sites = async (org: string) => {
    for (const k of [1, 2])
      await pgx.admin.insert(cmsSites).values({
        orgId: org,
        kind: "wordpress",
        baseUrl: `https://${org.slice(0, 8)}-${String(k)}.example`,
        credentialRef: `WP_${String(k)}`,
      });
  };
  /** A real first sign-in (it makes the account and its first client), with two sites. */
  const signUp = async (tag: string): Promise<Account> => {
    const authDb = (globalThis as { __authDb?: Db }).__authDb as Db;
    const email = `${tag}-${String(++n)}@example.com`;
    const tokenHash = hash(randomBytes(16).toString("hex"));
    expect(
      await createMagicLink(authDb, { email, tokenHash, ipHmac: hash("ip"), ttlSeconds: 900, maxLive: 3 }), // prettier-ignore
    ).toBe(true);
    const { secret, secretHash } = newSessionSecret();
    const got = await signInWithMagicLink(authDb, {
      tokenHash,
      sessionSecretHash: secretHash,
      ipHmac: hash("ip"),
      sessionTtlSeconds: 8 * 3600,
      signupsPerIpDay: 1000,
      budgetLimitMicros: BUDGET,
      budgetCurrency: "USD",
    });
    if (got === null) throw new Error("no sign-in");
    await sites(got.orgId);
    const [o] = await admin<{ parent: string }>(
      sql`select parent_org_id as parent from organizations where id = ${got.orgId}::uuid`,
    );
    return { account: o?.parent ?? "", c1: got.orgId, s: sealed(got.sessionId, secret) };
  };
  const handedOut = (r: Response): Signed => {
    const cookies = r.headers.getSetCookie();
    const value = (name: string) =>
      cookies
        .find((c) => c.startsWith(`${name}=`))
        ?.split(";")[0]
        ?.slice(name.length + 1) ?? "";
    const v = value(SESSION_COOKIE);
    return {
      id: v.split(".")[0] ?? "",
      cookie: `${SESSION_COOKIE}=${v}`,
      csrf: value(CSRF_COOKIE),
    };
  };

  it("lists only the session's own account's clients, and a second client appears after an add", async () => {
    const [a, b] = [await signUp("ann"), await signUp("bea")];
    const added = await send("POST", "/v1/clients", a.s, { name: "Ann Two" }, randomUUID());
    expect(added.status).toBe(201);
    const two = ((await added.json()) as { id: string }).id;
    await sites(two);
    const mine = await list(a.s);
    expect(mine.status).toBe(200);
    expect(names(mine.body).sort()).toHaveLength(2);
    expect(names(mine.body)).toContain("Ann Two");
    const theirs = await list(b.s);
    expect(names(theirs.body)).toHaveLength(1);
    expect(JSON.stringify(theirs.body)).not.toContain(two);
    expect(JSON.stringify(mine.body)).not.toContain(b.c1);
  });

  it("a switch replaces the session: old cookie 401, old expiry kept, event appended", async () => {
    const a = await signUp("sw");
    const added = await send("POST", "/v1/clients", a.s, { name: "Sw Two" }, randomUUID());
    const two = ((await added.json()) as { id: string }).id;
    const [old] = await admin<{ expires_at: string }>(
      sql`select expires_at from sessions where id = ${a.s.id}::uuid`,
    );
    const r = await send("POST", "/v1/session/client", a.s, { client_id: two });
    expect(r.status).toBe(200);
    const next = handedOut(r);
    expect(next.id).not.toBe(a.s.id);
    expect((await list(a.s)).status).toBe(401);
    const now = await list(next);
    expect(now.status).toBe(200);
    const [fresh] = await admin<{ org_id: string; expires_at: string }>(
      sql`select org_id, expires_at from sessions where id = ${next.id}::uuid`,
    );
    expect(fresh?.org_id).toBe(two);
    expect(new Date(fresh?.expires_at ?? 0).getTime()).toBe(new Date(old?.expires_at ?? 1).getTime()); // prettier-ignore
    const [ev] = await admin<{ n: string }>(
      sql`select count(*)::text as n from auth_events where kind = 'session_client_switched'`,
    );
    expect(Number(ev?.n)).toBeGreaterThanOrEqual(1);
  });

  it("a client of another account and an unknown id are the same 404; the session survives", async () => {
    const [a, b] = [await signUp("fa"), await signUp("fb")];
    const foreign = await send("POST", "/v1/session/client", a.s, { client_id: b.c1 });
    const unknown = await send("POST", "/v1/session/client", a.s, { client_id: randomUUID() });
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    const [f, u] = [(await foreign.json()) as Record<string, unknown>, (await unknown.json()) as Record<string, unknown>]; // prettier-ignore
    expect(f.code).toBe(u.code);
    expect((await list(a.s)).status).toBe(200);
  });

  it("an add is idempotent per key, capped, and a conflicting body is refused", async () => {
    const a = await signUp("cap");
    const key = randomUUID();
    const first = await send("POST", "/v1/clients", a.s, { name: "Cap Two" }, key);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { id: string; name: string };
    const again = await send("POST", "/v1/clients", a.s, { name: "Cap Two" }, key);
    expect(again.status).toBe(200);
    expect((await again.json()) as unknown).toEqual(firstBody);
    const other = await send("POST", "/v1/clients", a.s, { name: "Other" }, key);
    expect(other.status).toBe(409);
    expect(((await other.json()) as { code: string }).code).toBe("idempotency_key_mismatch");
    expect((await send("POST", "/v1/clients", a.s, { name: "Cap Three" }, randomUUID())).status).toBe(201); // prettier-ignore
    const over = await send("POST", "/v1/clients", a.s, { name: "Cap Four" }, randomUUID());
    expect(over.status).toBe(409);
    expect(((await over.json()) as { code: string }).code).toBe("client_limit_reached");
    // A replay of the first key is still a replay at the limit.
    expect((await send("POST", "/v1/clients", a.s, { name: "Cap Two" }, key)).status).toBe(200);
    const [bud] = await admin<{ n: string; limit: string }>(
      sql`select count(*)::text as n, min(limit_micros)::text as limit from budgets where org_id = ${firstBody.id}::uuid`, // prettier-ignore
    );
    expect(bud).toEqual({ n: "1", limit: BUDGET.toString() });
  });

  it("after a switch the report is the new client's, and the old client's is out of reach", async () => {
    const a = await signUp("rp");
    const added = await send("POST", "/v1/clients", a.s, { name: "Rp Two" }, randomUUID());
    const two = ((await added.json()) as { id: string }).id;
    const month = new Date().toISOString().slice(0, 7);
    const budgetOf = async (org: string) =>
      (await admin<{ id: string }>(sql`select id from budgets where org_id = ${org}::uuid`))[0]?.id;
    const reportBudget = async (s: Signed) => {
      const r = await send("GET", `/v1/report?month=${month}`, s);
      expect(r.status).toBe(200);
      return ((await r.json()) as { budget: { budget_id: string } | null }).budget?.budget_id;
    };
    expect(await reportBudget(a.s)).toBe(await budgetOf(a.c1));
    const r = await send("POST", "/v1/session/client", a.s, { client_id: two });
    expect(r.status).toBe(200);
    const next = handedOut(r);
    const [first, second] = [await budgetOf(a.c1), await budgetOf(two)];
    expect(first).not.toBe(second);
    expect(await reportBudget(next)).toBe(second);
    expect((await send("GET", `/v1/report?month=${month}`, a.s)).status).toBe(401);
  });

  it("an add key used before a switch is a replay after it: 200, the same body, no new client", async () => {
    const a = await signUp("rs");
    const key = randomUUID();
    const first = await send("POST", "/v1/clients", a.s, { name: "Rs Two" }, key);
    expect(first.status).toBe(201);
    const body = (await first.json()) as { id: string; name: string };
    const swapped = await send("POST", "/v1/session/client", a.s, { client_id: body.id });
    expect(swapped.status).toBe(200);
    const next = handedOut(swapped);
    const count = async () =>
      Number(
        (
          await admin<{ n: string }>(
            sql`select count(*)::text as n from organizations where parent_org_id = ${a.account}::uuid`,
          )
        )[0]?.n,
      );
    const before = await count();
    const again = await send("POST", "/v1/clients", next, { name: "Rs Two" }, key);
    expect(again.status).toBe(200);
    expect((await again.json()) as unknown).toEqual(body);
    expect(await count()).toBe(before);
  });
});
