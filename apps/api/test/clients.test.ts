// ADR-005 §12 (spec docs/debut/f3b-f5-db-interfaces-spec.md Part A): `GET /v1/clients`,
// `POST /v1/clients`, `POST /v1/session/client`. PGlite with all migrations for the real session,
// key, lock and rate-limit checks; the store is a stand-in over the same tables until C1's
// functions (migration 0089) land. Two accounts A and B, two clients each (A1, A2, B1, B2), two
// sites per client. A's person has users in A1 and A2; a second person ("sam") in A1 only.
import { randomUUID } from "node:crypto";
import { jcsSha256 } from "@levyrail/contracts";
import { SwitchClientResponse } from "@levyrail/contracts/api";
import { cmsSites, type Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
  sessionTag,
} from "../src/auth/session-cookie.js";
import { FakeEmailSender } from "../src/auth/email-sender.js";
import { fakeHumanCheck } from "../src/auth/human-check.js";
import { createApp } from "../src/index.js";
import type { ApiDeps } from "../src/deps.js";
import type { ClientsStore, SessionClient, SessionCredential } from "../src/routes/clients.js";
import { PEPPER, setupActions } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const IP_KEY = "k".repeat(40);
const TAG = "Levyrail-Session";
const BUDGET = 5_000_000n;

type AddInput = Parameters<ClientsStore["add"]>[0];

async function rows<T>(db: Db, q: ReturnType<typeof sql>): Promise<T[]> {
  const result: unknown = await db.execute(q);
  return (result as { rows: T[] }).rows;
}

/**
 * The rules of spec A.2 over the real tables, as the SECURITY DEFINER functions will apply them:
 * the session is the only input that names a tenant; "allowed" is one lookup.
 */
class TableStore implements ClientsStore {
  readonly events: string[] = [];
  readonly calls: string[] = [];
  readonly keys = new Map<string, { orgId: string; name: string; fingerprint: string }>();
  readonly lockedTargets = new Set<string>();
  readonly switches: { clientOrgId: string; ipHmac: string }[] = [];
  constructor(private readonly db: Db) {}

  private async session(s: SessionCredential) {
    const [r] = await rows<{ org_id: string; person_id: string; account: string; locked: boolean }>(
      this.db,
      sql`select s.org_id, s.person_id, o.parent_org_id as account, org_locked(s.org_id) as locked
          from sessions s join organizations o on o.id = s.org_id
          where s.id = ${s.sessionId}::uuid and s.secret_hash = ${s.secretHash}
            and s.revoked_at is null and s.expires_at > clock_timestamp()`,
    );
    return r;
  }

  async list(s: SessionCredential) {
    this.calls.push("list");
    const me = await this.session(s);
    if (me === undefined) return "invalid_session" as const;
    if (me.locked) return "locked" as const;
    const found = await rows<{ id: string; name: string }>(
      this.db,
      sql`select o.id, o.name from organizations o
          where o.kind = 'seller' and o.parent_org_id = ${me.account}::uuid
            and exists (select 1 from users u where u.org_id = o.id and u.person_id = ${me.person_id}::uuid)
          order by o.name, o.id`,
    );
    return found.map((r): SessionClient => ({
      orgId: r.id,
      name: r.name,
      current: r.id === me.org_id,
    }));
  }

  async switch(
    s: SessionCredential & { clientOrgId: string; newSecretHash: string; ipHmac: string },
  ) {
    this.calls.push("switch");
    const me = await this.session(s);
    if (me === undefined) return { kind: "invalid_session" as const };
    const [target] = await rows<{ user_id: string; locked: boolean }>(
      this.db,
      sql`select u.id as user_id, org_locked(o.id) as locked from organizations o
          join users u on u.org_id = o.id and u.person_id = ${me.person_id}::uuid
          where o.id = ${s.clientOrgId}::uuid and o.kind = 'seller' and o.parent_org_id = ${me.account}::uuid`,
    );
    if (target === undefined) return { kind: "not_found" as const };
    if (me.locked || target.locked || this.lockedTargets.has(s.clientOrgId))
      return { kind: "locked" as const };
    const id = randomUUID();
    const [made] = await rows<{ expires_at: string }>(
      this.db,
      sql`with old as (
            update sessions set revoked_at = clock_timestamp() where id = ${s.sessionId}::uuid
            returning expires_at)
          insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          select ${id}::uuid, ${s.clientOrgId}::uuid, ${target.user_id}::uuid, ${me.person_id}::uuid,
                 ${s.newSecretHash}, ${s.ipHmac}, clock_timestamp(), old.expires_at from old
          returning expires_at`,
    );
    if (made === undefined) throw new Error("no session made");
    this.events.push("session_client_switched");
    this.switches.push({ clientOrgId: s.clientOrgId, ipHmac: s.ipHmac });
    return {
      kind: "switched" as const,
      sessionId: id,
      orgId: s.clientOrgId,
      expiresAt: new Date(made.expires_at),
    };
  }

  /** What each add was given, apart from the credential. */
  readonly adds: Omit<AddInput, keyof SessionCredential>[] = [];

  /**
   * C1's order: the session, the lock (a replay too), then the key of the account org and the
   * route (so a key used before a switch is a replay after it), answered before the limit.
   */
  async add(s: AddInput) {
    this.calls.push("add");
    this.adds.push({
      name: s.name,
      maxClients: s.maxClients,
      budgetCurrency: s.budgetCurrency,
      budgetLimitMicros: s.budgetLimitMicros,
      idempotencyKey: s.idempotencyKey,
      fingerprint: s.fingerprint,
    });
    const me = await this.session(s);
    if (me === undefined) return { kind: "invalid_session" as const };
    if (me.locked) return { kind: "locked" as const };
    const seen = this.keys.get(`${me.account}|${s.idempotencyKey}`);
    if (seen !== undefined)
      return seen.fingerprint === s.fingerprint
        ? { kind: "replayed" as const, orgId: seen.orgId, name: seen.name }
        : { kind: "idempotency_conflict" as const };
    const [n] = await rows<{ n: number }>(
      this.db,
      sql`select count(*)::int as n from organizations where parent_org_id = ${me.account}::uuid`,
    );
    if ((n?.n ?? 0) >= s.maxClients) return { kind: "limit_reached" as const };
    const orgId = await client(this.db, me.account, s.name, me.person_id);
    this.keys.set(`${me.account}|${s.idempotencyKey}`, {
      orgId,
      name: s.name,
      fingerprint: s.fingerprint,
    });
    this.events.push("client_added");
    return { kind: "added" as const, orgId };
  }
}

/** A client org of `account` with two sites, and a user of `person` in it when given. */
async function client(db: Db, account: string, name: string, person?: string): Promise<string> {
  const [o] = await rows<{ id: string }>(
    db,
    sql`insert into organizations (id, kind, parent_org_id, name) values (gen_random_uuid(), 'seller', ${account}::uuid, ${name}) returning id`,
  );
  if (o === undefined) throw new Error("no org");
  for (const n of [1, 2])
    await db.insert(cmsSites).values({
      orgId: o.id,
      kind: "wordpress",
      baseUrl: `https://${name.toLowerCase().replace(/\W/g, "")}${String(n)}.example`,
      credentialRef: `WP_${String(n)}`,
    });
  if (person !== undefined)
    await db.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), ${o.id}::uuid, ${name}, ${person}::uuid)`,
    );
  return o.id;
}

interface Signed {
  id: string;
  cookie: string;
  csrf: string;
  tag: string;
}
const sealed = (id: string, secret: string): Signed => ({
  id,
  cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
  csrf: csrfToken(SECRET, id),
  tag: sessionTag(SECRET, id),
});

let t: Awaited<ReturnType<typeof setupActions>>;
let store: TableStore;
let app: ReturnType<typeof createApp>;
let A: { account: string; c1: string; c2: string };
let B: { account: string; c1: string; c2: string };
let ann: { person: string; session: Signed }; // users in A1 and A2
let sam: { person: string; session: Signed }; // a user in A1 only
let bea: { person: string; session: Signed }; // users in B1 and B2

/** The app of the tests; `without` leaves dependencies out. */
const build = (extra: Partial<ApiDeps> = {}, without: (keyof ApiDeps)[] = []) => {
  const deps: Record<string, unknown> = {
    db: t.db,
    apiKey: { pepper: PEPPER },
    session: { sessionSecret: SECRET },
    rateLimit: {
      ipHashKey: IP_KEY,
      socketAddress: () => "203.0.113.7",
      ipPerMinute: 10_000,
      keyPerMinute: 10_000,
    },
    // The sign-in settings: the budget a client gets is sign-up's (LEVYRAIL_FREE_BUDGET_MICROS).
    auth: {
      authDb: t.db,
      limitDb: t.db,
      humanCheck: fakeHumanCheck(),
      emailSender: new FakeEmailSender(),
      ipHashKey: IP_KEY,
      appOrigin: "https://app.example.com",
      verify: { signupsPerIpDay: 5, freeBudgetMicros: BUDGET },
    },
    clients: store,
    logger: { error: () => undefined },
    ...extra,
  };
  const kept = Object.entries(deps).filter(([k]) => !(without as string[]).includes(k));
  return createApp(Object.fromEntries(kept) as unknown as ApiDeps);
};

async function person(name: string, orgs: string[]): Promise<string> {
  const id = randomUUID();
  await t.db.execute(
    sql`insert into people (id, email) values (${id}::uuid, ${`${name}@example.com`})`,
  );
  for (const o of orgs)
    await t.db.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (gen_random_uuid(), ${o}::uuid, ${name}, ${id}::uuid)`,
    );
  return id;
}

/** A session of `person` in `org`, started `hoursAgo` (it ends 8 hours after it started). */
async function signIn(personId: string, org: string, hoursAgo = 0): Promise<Signed> {
  const id = randomUUID();
  const { secret, secretHash } = newSessionSecret();
  await t.db.execute(sql`
    insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    select ${id}::uuid, ${org}::uuid, u.id, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
           x.c, x.c + interval '8 hours'
    from users u, (select clock_timestamp() - make_interval(hours => ${hoursAgo}) as c) x
    where u.org_id = ${org}::uuid and u.person_id = ${personId}::uuid`);
  return sealed(id, secret);
}

async function account(name: string) {
  const [o] = await rows<{ id: string }>(
    t.db,
    sql`insert into organizations (id, kind, name) values (gen_random_uuid(), 'platform', ${name}) returning id`,
  );
  if (o === undefined) throw new Error("no account");
  return {
    account: o.id,
    c1: await client(t.db, o.id, `${name}1`),
    c2: await client(t.db, o.id, `${name}2`),
  };
}

beforeEach(async () => {
  t = await setupActions();
  store = new TableStore(t.db);
  A = await account("A");
  B = await account("B");
  const annId = await person("ann", [A.c1, A.c2]);
  const samId = await person("sam", [A.c1]);
  const beaId = await person("bea", [B.c1, B.c2]);
  ann = { person: annId, session: await signIn(annId, A.c1) };
  sam = { person: samId, session: await signIn(samId, A.c1) };
  bea = { person: beaId, session: await signIn(beaId, B.c1) };
  app = build();
});
afterEach(async () => {
  await t.client.close();
});

const send = (
  method: string,
  path: string,
  s: Signed | null,
  body?: unknown,
  headers: Record<string, string> = {},
  on = app,
) =>
  on.request(path, {
    method,
    headers: {
      ...(s === null ? {} : { Cookie: s.cookie, "X-CSRF-Token": s.csrf }),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
const list = (s: Signed) => send("GET", "/v1/clients", s);
const add = (s: Signed, body: unknown, key: string | null = "k1") =>
  send("POST", "/v1/clients", s, body, key === null ? {} : { "Idempotency-Key": `"${key}"` });
const switchTo = (s: Signed, clientId: unknown) =>
  send("POST", "/v1/session/client", s, { client_id: clientId });
const code = async (r: Response) => ((await r.json()) as { code: string }).code;
const sessionCount = async () =>
  (await rows<{ n: number }>(t.db, sql`select count(*)::int as n from sessions`))[0]?.n;
const orgCount = async () =>
  (await rows<{ n: number }>(t.db, sql`select count(*)::int as n from organizations`))[0]?.n;

/** The session a switch answer hands out, read from its cookies. */
function handedOut(r: Response): Signed {
  const cookies = r.headers.getSetCookie();
  const value = (name: string) =>
    cookies
      .find((c) => c.startsWith(`${name}=`))
      ?.split(";")[0]
      ?.slice(name.length + 1) ?? "";
  const sealedValue = value(SESSION_COOKIE);
  const id = sealedValue.split(".")[0] ?? "";
  return {
    id,
    cookie: `${SESSION_COOKIE}=${sealedValue}`,
    csrf: value(CSRF_COOKIE),
    tag: sessionTag(SECRET, id),
  };
}

const ROUTES: [string, string, unknown][] = [
  ["GET", "/v1/clients", undefined],
  ["POST", "/v1/clients", { name: "New" }],
  ["POST", "/v1/session/client", { client_id: randomUUID() }],
];

describe("who may call them (ADR-005 §12 items 8, 9, 16)", () => {
  it("nobody without a session; an agent key is wrong_principal_kind, a person's key session_required", async () => {
    const agent = await t.agentKey(t.A);
    const human = await t.humanKey(t.A);
    for (const [method, path, body] of ROUTES) {
      expect([path, (await send(method, path, null, body)).status]).toEqual([path, 401]);
      for (const [key, expected] of [
        [agent, "wrong_principal_kind"],
        [human, "session_required"],
      ] as const) {
        const r = await send(method, path, null, body, {
          Authorization: `Bearer ${key}`,
          "Idempotency-Key": '"k"',
        });
        expect([path, r.status, await code(r)]).toEqual([path, 403, expected]);
      }
    }
    expect(store.calls).toEqual([]);
  });

  it("the CSRF header is required on the GET and on both POSTs", async () => {
    for (const [method, path, body] of ROUTES) {
      const r = await app.request(path, {
        method,
        headers: {
          Cookie: ann.session.cookie,
          "Content-Type": "application/json",
          "Idempotency-Key": '"k"',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect([path, r.status, await code(r)]).toEqual([path, 403, "csrf_failed"]);
    }
    expect(store.calls).toEqual([]);
  });

  it("a locked account is 403 account_locked on all three and nothing is written", async () => {
    await t.db.execute(
      sql`select org_id from lock_account(${A.account}::uuid, 'ops:test', 'test')`,
    );
    const [sessions, orgs] = [await sessionCount(), await orgCount()];
    for (const [method, path, body] of ROUTES) {
      const r = await send(method, path, ann.session, body, { "Idempotency-Key": '"k"' });
      expect([path, r.status, await code(r)]).toEqual([path, 403, "account_locked"]);
    }
    // B is another account: it never notices.
    expect((await list(bea.session)).status).toBe(200);
    expect([await sessionCount(), await orgCount(), store.events]).toEqual([sessions, orgs, []]);
  });

  it("a store answer `locked` (the target org is locked) is 403 account_locked", async () => {
    store.lockedTargets.add(A.c2);
    const r = await switchTo(ann.session, A.c2);
    expect([r.status, await code(r)]).toEqual([403, "account_locked"]);
    expect(r.headers.getSetCookie()).toEqual([]);
    expect((await list(ann.session)).status).toBe(200); // the old session still works
  });

  it("without the store the routes are not registered; with it, the session secret and the limits are required", async () => {
    const bare = build({}, ["clients"]);
    for (const [method, path, body] of ROUTES)
      expect((await send(method, path, ann.session, body, {}, bare)).status).toBe(404);
    expect(() => build({}, ["rateLimit"])).toThrow(/LEVYRAIL_IP_HASH_KEY/);
    expect(() => build({}, ["session"])).toThrow(/LEVYRAIL_SESSION_SECRET/);
    expect(() => build({}, ["auth"])).toThrow(/LEVYRAIL_FREE_BUDGET_MICROS/);
    expect(() => build({ maxClients: 0 })).toThrow(/maxClients/);
    expect(() => build({ clientsPerHour: 1.5 })).toThrow(/clientsPerHour/);
  });
});

describe("GET /v1/clients", () => {
  it("lists the allowed clients of the session's account, ordered by name, and marks the current one", async () => {
    const r = await list(ann.session);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(await r.json()).toEqual({
      clients: [
        { id: A.c1, name: "A1", current: true },
        { id: A.c2, name: "A2", current: false },
      ],
    });
    // The second person has a user in A1 only; B sees only B.
    expect(await (await list(sam.session)).json()).toEqual({
      clients: [{ id: A.c1, name: "A1", current: true }],
    });
    const b = (await (await list(bea.session)).json()) as { clients: { id: string }[] };
    expect(b.clients.map((k) => k.id)).toEqual([B.c1, B.c2]);
  });

  it("takes no query", async () => {
    const r = await send("GET", "/v1/clients?org_id=x", ann.session);
    expect([r.status, await code(r)]).toEqual([400, "validation_failed"]);
    expect(store.calls).toEqual([]);
  });
});

describe("POST /v1/session/client", () => {
  it("replaces the session: new id, CSRF token, tag and cookies; the old expiry; the old cookie is 401", async () => {
    const old = await signIn(ann.person, A.c1, 7); // 7 hours into its 8
    const [expires] = await rows<{ e: string }>(
      t.db,
      sql`select expires_at as e from sessions where id = ${old.id}::uuid`,
    );
    const r = await switchTo(old, A.c2);
    expect(r.status).toBe(200);
    const body = SwitchClientResponse.parse(await r.json());
    const now = handedOut(r);
    expect(body.org).toEqual({ id: A.c2, name: "A2" });
    expect(body.locked).toBe(false);
    expect(body.user.email).toBe("ann@example.com");
    expect(body.expires_at).toBe(new Date(expires?.e ?? "").toISOString());
    expect(body.csrf_token).toBe(now.csrf);
    expect(now.id).not.toBe(old.id);
    expect(body.csrf_token).not.toBe(old.csrf);
    expect(r.headers.get(TAG)).toBe(now.tag);
    expect(now.tag).not.toBe(old.tag);
    // Both cookies live no longer than the hour the old session had left.
    for (const c of r.headers.getSetCookie()) {
      const age = Number(/Max-Age=(\d+)/.exec(c)?.[1]);
      expect(age).toBeGreaterThan(0);
      expect(age).toBeLessThanOrEqual(3600);
    }
    // The client address goes to the store only as its keyed hash.
    expect(store.switches[0]?.ipHmac).toMatch(/^[0-9a-f]{64}$/);

    expect((await list(old)).status).toBe(401);
    const listed = (await (await list(now)).json()) as {
      clients: { id: string; current: boolean }[];
    };
    expect(listed.clients.find((k) => k.current)?.id).toBe(A.c2);
    // The old CSRF token is refused on the new session.
    const stale = await send("GET", "/v1/clients", { ...now, csrf: old.csrf });
    expect([stale.status, await code(stale)]).toEqual([403, "csrf_failed"]);
    // Switching to the session's own client is allowed and is a new session too.
    const again = await switchTo(now, A.c2);
    expect(again.status).toBe(200);
    expect(handedOut(again).id).not.toBe(now.id);
  });

  it("a foreign, a not-allowed and an unknown client are the same 404 and write nothing", async () => {
    const [sessions, events] = [await sessionCount(), store.events.length];
    const answers: [number, string][] = [];
    for (const [s, target] of [
      [ann.session, B.c1],
      [sam.session, A.c2],
      [ann.session, randomUUID()],
      [ann.session, A.account], // the account org is never a client
    ] as const) {
      const r = await switchTo(s, target);
      answers.push([r.status, await r.text()]);
      expect(r.headers.getSetCookie()).toEqual([]);
    }
    expect(answers[0]?.[0]).toBe(404);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect([await sessionCount(), store.events.length]).toEqual([sessions, events]);
    expect((await list(ann.session)).status).toBe(200);
  });

  it("a malformed id or another field is 400 before the store", async () => {
    for (const body of [
      { client_id: "not-a-uuid" },
      { client_id: A.c2, org_id: A.c2 },
      {},
      [A.c2],
    ]) {
      const r = await send("POST", "/v1/session/client", ann.session, body);
      expect([JSON.stringify(body), r.status, await code(r)]).toEqual([
        JSON.stringify(body),
        400,
        "validation_failed",
      ]);
    }
    expect(store.calls).toEqual([]);
  });
});

describe("POST /v1/clients", () => {
  it("adds a client of the account (201), does not switch, and refuses one over the limit (409)", async () => {
    const r = await add(ann.session, { name: "Café Ltd" });
    expect(r.status).toBe(201);
    const made = (await r.json()) as { id: string; name: string };
    expect(made.name).toBe("Café Ltd"); // NFC
    const listed = (await (await list(ann.session)).json()) as {
      clients: { id: string; current: boolean }[];
    };
    expect(listed.clients.find((k) => k.current)).toMatchObject({ id: A.c1 });
    expect(listed.clients.map((k) => k.id)).toContain(made.id);
    // B's person never sees it, and cannot switch to it.
    const b = (await (await list(bea.session)).json()) as { clients: { id: string }[] };
    expect(b.clients.map((k) => k.id)).not.toContain(made.id);
    expect((await switchTo(bea.session, made.id)).status).toBe(404);

    // A has 3 clients now: the default limit.
    const orgs = await orgCount();
    const over = await add(ann.session, { name: "Fourth" }, "k2");
    expect([over.status, await code(over)]).toEqual([409, "client_limit_reached"]);
    expect(await orgCount()).toBe(orgs);
  });

  it("an owner who does not hold the account is 403 not_account_holder, not a role (ADR-017 §2.5)", async () => {
    const clients: ClientsStore = {
      list: (s) => store.list(s),
      switch: (s) => store.switch(s),
      add: (s) =>
        s.sessionId === ann.session.id
          ? Promise.resolve({ kind: "not_account_holder" })
          : store.add(s),
    };
    app = build({ clients });
    const orgs = await orgCount();
    const r = await add(ann.session, { name: "Third" });
    const body = (await r.json()) as Record<string, unknown>;
    expect([r.status, body.code, body.retryable]).toEqual([403, "not_account_holder", false]);
    expect(body).not.toHaveProperty("required_role");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(await orgCount()).toBe(orgs);
    // B's holder is not touched by it.
    expect((await add(bea.session, { name: "Third" })).status).toBe(201);
  });

  it("LEVYRAIL_FREE_MAX_CLIENTS reaches the store", async () => {
    app = build({ maxClients: 2 });
    const r = await add(ann.session, { name: "Third" });
    expect([r.status, await code(r)]).toEqual([409, "client_limit_reached"]);
  });

  it("an Idempotency-Key replay answers 200 with the same body, also after a switch to the new client", async () => {
    const first = await add(ann.session, { name: "New" });
    expect(first.status).toBe(201);
    const body: unknown = await first.json();
    const orgs = await orgCount();
    const replay = await add(ann.session, { name: "New" });
    expect([replay.status, await replay.json()]).toEqual([200, body]);
    const moved = await switchTo(ann.session, (body as { id: string }).id);
    expect(moved.status).toBe(200);
    const after = await add(handedOut(moved), { name: "New" });
    expect([after.status, await after.json()]).toEqual([200, body]);
    expect(await orgCount()).toBe(orgs);
    const other = await add(handedOut(moved), { name: "Other" });
    expect([other.status, await code(other)]).toEqual([409, "idempotency_key_mismatch"]);
    // The route keeps no idempotency row of its own: the database function holds the key.
    const [kept] = await rows<{ n: number }>(
      t.db,
      sql`select count(*)::int as n from idempotency_keys`,
    );
    expect(kept?.n).toBe(0);
  });

  it("hands the store the configured budget, the key and the fingerprint of the NFC name", async () => {
    await add(ann.session, { name: "Café" }, "key-1");
    expect(store.adds).toEqual([
      {
        name: "Café",
        maxClients: 3,
        budgetCurrency: "USD",
        budgetLimitMicros: BUDGET,
        idempotencyKey: "key-1",
        fingerprint: jcsSha256({ name: "Café" }),
      },
    ]);
  });

  it("a replay is answered before the limit, and a locked account is locked for a replay too", async () => {
    const first = await add(ann.session, { name: "Third" });
    expect(first.status).toBe(201);
    const body: unknown = await first.json();
    // A is at its limit of 3: a new key is refused, the old one still replays.
    expect((await add(ann.session, { name: "Fourth" }, "k2")).status).toBe(409);
    const replay = await add(ann.session, { name: "Third" });
    expect([replay.status, await replay.json()]).toEqual([200, body]);
    await t.db.execute(
      sql`select org_id from lock_account(${A.account}::uuid, 'ops:test', 'test')`,
    );
    const locked = await add(ann.session, { name: "Third" });
    expect([locked.status, await code(locked)]).toEqual([403, "account_locked"]);
  });

  it("the store's `locked` and `invalid_session` answers are 403 and 401", async () => {
    const answers: ClientsStore = {
      list: () => Promise.resolve("invalid_session"),
      switch: () => Promise.resolve({ kind: "locked" }),
      add: () => Promise.resolve({ kind: "locked" }),
    };
    app = build({ clients: answers });
    const listed = await list(ann.session);
    expect(listed.status).toBe(401);
    expect(listed.headers.getSetCookie().join()).toMatch(/Max-Age=0/);
    expect((await add(ann.session, { name: "X" })).status).toBe(403);
    expect((await switchTo(ann.session, A.c2)).status).toBe(403);
  });

  it("the body is closed: budget, currency, org_id or an unknown key is 400; the name is one line of 1-80", async () => {
    for (const body of [
      { name: "X", budget: "5000000" },
      { name: "X", currency: "USD" },
      { name: "X", org_id: A.c2 },
      { name: "X", plan: "free" },
      { name: "" },
      { name: "two\nlines" },
      { name: "x".repeat(81) },
      {},
    ]) {
      const r = await add(ann.session, body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 400]);
    }
    const missing = await add(ann.session, { name: "X" }, null);
    expect([missing.status, await code(missing)]).toEqual([400, "idempotency_key_missing"]);
    expect(store.calls).toEqual([]);
  });
});

describe("the clients bucket (ADR-005 §12 item 11)", () => {
  it("adds and switches share clients:<person id>: 429 over the limit, other persons untouched", async () => {
    app = build({ clientsPerHour: 3 });
    expect((await add(ann.session, { name: "N1" }, "a")).status).toBe(201);
    let s = handedOut(await switchTo(ann.session, A.c2));
    s = handedOut(await switchTo(s, A.c1));
    const r = await switchTo(s, A.c2);
    expect([r.status, await code(r)]).toEqual([429, "rate_limited"]);
    expect(r.headers.get("RateLimit-Limit")).toBe("3");
    expect(Number(r.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await add(s, { name: "N2" }, "b")).status).toBe(429);
    expect((await switchTo(bea.session, B.c2)).status).toBe(200);
    // The list is a read: it does not count in this bucket.
    expect((await list(s)).status).toBe(200);
  });

  it("a counter that cannot be written is 503 and the store is not called (fail closed)", async () => {
    await t.db.execute(sql`
      create function fail_clients_bucket() returns trigger language plpgsql as $$
      begin
        if new.bucket like 'clients:%' then raise exception 'counter down'; end if;
        return new;
      end $$`);
    await t.db.execute(sql`
      create trigger fail_clients_bucket before insert or update on rate_limit_buckets
      for each row execute function fail_clients_bucket()`);
    for (const r of [await switchTo(ann.session, A.c2), await add(ann.session, { name: "N" })])
      expect([r.status, await code(r)]).toEqual([503, "service_unavailable"]);
    expect(store.calls).toEqual([]);
    expect((await list(ann.session)).status).toBe(200);
  });
});
