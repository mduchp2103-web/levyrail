// REAL POSTGRES, Mailchimp connect (docs/api-spec-v1.md §6.6g; docs/connectors/mailchimp.md §5):
// `POST /v1/connectors/mailchimp/connect` under role levyrail_app. Two tenants (A, B), each with its
// own site, agent, user and session. The data center is a local HTTPS server with a test certificate,
// so each case says how many reads were made, to which host and path, and that none was made at all.
import { randomBytes, randomUUID } from "node:crypto";
import { ConnectorAccount } from "@levyrail/contracts/api";
import {
  type ConnectorKey,
  connectorSecretFor,
  createApiKey,
  openConnectorSecret,
  revokeConnectorAccount,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";
import { type Reply, Store, makeCert } from "./woo-store-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const SECRET = "s".repeat(40);
const SEAL: ConnectorKey = { id: "k1", key: randomBytes(32) };
const PATH = "/v1/connectors/mailchimp/connect";
const ACCOUNTS = "/v1/connectors/accounts";
const READ = "GET /3.0/?fields=account_id";
const HOST_19 = "us19.api.mailchimp.com";
const HOST_2 = "us2.api.mailchimp.com";
// Two keys that share no 8-character run, so that "no part of the key" can be tested by slices.
const KEY_A = `${"0123456789abcdef".repeat(2)}-us19`;
const KEY_B = `${"fedcba9876543210".repeat(2)}-us2`;
const ok = (id: string): Reply => ({ status: 200, body: JSON.stringify({ account_id: id }) });
const body = (over: Record<string, unknown> = {}) => ({
  label: "Newsletter",
  secret: KEY_A,
  audience_ids: ["a1b2c3d4e5", "f6"],
  writes_acknowledged: true,
  ...over,
});

interface Person {
  cookie: string;
  csrf: string;
  user: string;
}

describePg("Mailchimp connect route (spec §6.6g, real Postgres)", () => {
  let pgx: FreshPostgres;
  let store: Store;
  let cert = "";
  let n = 0;
  let logged: unknown[] = [];
  /** Delays the name lookup of the read, so that two connects both pass the pre-check first. */
  let lookupDelayMs = 0;
  let app: ReturnType<typeof createApp>;
  const make = (key: ConnectorKey | null, over: { timeoutMs?: number } = {}) =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger: { error: (...a: unknown[]) => void logged.push(a) },
      connectors: { key, get: () => Promise.reject(new Error("the read-only check is not used")) },
      mailchimpConnect: {
        network: {
          devPrivateHosts: new Set([HOST_19, HOST_2]),
          env: { LEVYRAIL_ENV: "development" },
          ca: cert,
          timeoutMs: over.timeoutMs ?? 3_000,
          lookup: async () => {
            if (lookupDelayMs > 0) await new Promise((r) => setTimeout(r, lookupDelayMs));
            return [{ address: "127.0.0.1", family: 4 }];
          },
          devPort: store.port,
        },
      },
    });

  beforeAll(async () => {
    pgx = await freshPostgres();
    const made = makeCert([HOST_19, HOST_2]);
    cert = made.cert;
    store = new Store(made.cert, made.key);
    await store.start();
    app = make(SEAL);
  });
  afterAll(async () => {
    store.stop();
    await pgx.close();
  });
  beforeEach(() => {
    store.seen.length = 0;
    store.replies = new Map();
    store.replies.set(READ, ok("9a8b7c"));
    logged = [];
    lookupDelayMs = 0;
  });

  const signIn = async (t: DelegatedTenant, role = "owner"): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid, ${role})`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
    };
  };
  const pair = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `McA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `McB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pb: await signIn(b) };
  };
  const send = (p: Person, payload?: unknown, raw?: string, on = app, path = PATH) =>
    on.request(path, {
      method: "POST",
      headers: {
        Cookie: p.cookie,
        "X-CSRF-Token": p.csrf,
        "Content-Type": "application/json",
      },
      body: raw ?? JSON.stringify(payload),
    });
  const problemOf = async (r: Response) => {
    const text = await r.text();
    return { status: r.status, code: (JSON.parse(text) as { code?: string }).code, text };
  };
  const rows = (t: DelegatedTenant) =>
    queryRows<{ live: string; all: string; secrets: string }>(
      pgx.admin,
      sql`select (select count(*) from connector_accounts where org_id = ${t.org}::uuid and provider = 'mailchimp' and revoked_at is null)::text as live,
                 (select count(*) from connector_accounts where org_id = ${t.org}::uuid and provider = 'mailchimp')::text as "all",
                 (select count(*) from connector_secrets where org_id = ${t.org}::uuid)::text as secrets`,
    ).then((r) => r[0]);
  /** Everything the org holds as text, outside the sealed bytes: accounts and action events. */
  const stored = async (t: DelegatedTenant) =>
    (
      await queryRows<{ t: string }>(
        pgx.admin,
        sql`select row_to_json(x)::text as t from (
              select id, provider, label, host, credential_ref, provider_account_id, allowed_object_ids, read_scopes
                from connector_accounts where org_id = ${t.org}::uuid) x
            union all
            select row_to_json(e)::text from action_events e where e.org_id = ${t.org}::uuid`,
      )
    )
      .map((r) => r.t)
      .join("\n");
  /** The key or any 8-character part of it, in a text. */
  const leaks = (text: string, key: string): boolean => {
    for (let i = 0; i + 8 <= key.length; i++) if (text.includes(key.slice(i, i + 8))) return true;
    return false;
  };
  const noKeyAnywhere = async (texts: string[], t: DelegatedTenant, key: string) => {
    for (const text of [...texts, JSON.stringify(logged), await stored(t)])
      expect(leaks(text, key)).toBe(false);
    // Basic authentication carries the key to Mailchimp, and only there.
    const sent = Buffer.from(
      (store.seen[0]?.headers.authorization ?? "Basic ").slice(6),
      "base64",
    ).toString();
    if (store.seen.length > 0) expect(sent).toBe(`levyrail:${key}`);
  };

  it("connects: one read on the key's own data center, a sealed key, the account id and the audiences", async () => {
    const { a, pa } = await pair();
    const r = await send(pa, body());
    expect(r.status).toBe(201);
    const text = await r.text();
    const account = ConnectorAccount.parse(JSON.parse(text));
    expect(account).toMatchObject({
      provider: "mailchimp",
      label: "Newsletter",
      host: HOST_19,
      revoked_at: null,
    });
    // Exactly one read, the fixed one, with the host header of the key's data center.
    expect(store.seen.map((s) => [s.method, s.url])).toEqual([["GET", "/3.0/?fields=account_id"]]);
    expect(store.seen[0]?.headers.host?.startsWith(`${HOST_19}:`)).toBe(true);
    // The answer holds neither the audiences nor the account id nor a credential name.
    for (const secretish of ["a1b2c3d4e5", "9a8b7c", "credential_ref", "audience"])
      expect(text).not.toContain(secretish);
    expect(r.headers.get("Cache-Control")).toBe("no-store");

    expect(await rows(a)).toEqual({ live: "1", all: "1", secrets: "1" });
    const got = await withOrg(pgx.worker, a.org, (tx) =>
      connectorSecretFor(tx, "mailchimp", HOST_19),
    );
    expect(got).toMatchObject({
      providerAccountId: "9a8b7c",
      allowedObjectIds: ["a1b2c3d4e5", "f6"],
      host: HOST_19,
    });
    expect(got?.readScopes ?? null).toBeNull();
    if (got === null) return;
    expect(
      openConnectorSecret(
        SEAL,
        { orgId: a.org, accountId: account.id, provider: "mailchimp", host: HOST_19 },
        got.sealed,
      ),
    ).toBe(KEY_A);
    const by = await queryRows<{ u: string }>(
      pgx.admin,
      sql`select created_by_user_id::text as u from connector_accounts where org_id = ${a.org}::uuid`,
    );
    expect(by).toEqual([{ u: pa.user }]);
    await noKeyAnywhere([text], a, KEY_A);
  });

  it("two orgs: each account is its own org's, with its own data center and sealed key; the org is the session's only", async () => {
    const { a, b, pa, pb } = await pair();
    store.replies.set(READ, ok("acctaa"));
    expect((await send(pa, body())).status).toBe(201);
    store.replies.set(READ, ok("acctbb"));
    const rb = await send(pb, body({ secret: KEY_B, label: "Other", audience_ids: ["zz9"] }));
    expect(rb.status).toBe(201);
    expect(store.seen.map((s) => s.headers.host?.split(":")[0])).toEqual([HOST_19, HOST_2]);
    expect(await rows(a)).toEqual({ live: "1", all: "1", secrets: "1" });
    expect(await rows(b)).toEqual({ live: "1", all: "1", secrets: "1" });
    const one = await withOrg(pgx.worker, a.org, (tx) =>
      connectorSecretFor(tx, "mailchimp", HOST_19),
    );
    const two = await withOrg(pgx.worker, b.org, (tx) =>
      connectorSecretFor(tx, "mailchimp", HOST_2),
    );
    expect([one?.providerAccountId, one?.allowedObjectIds]).toEqual(["acctaa", ["a1b2c3d4e5", "f6"]]); // prettier-ignore
    expect([two?.providerAccountId, two?.allowedObjectIds]).toEqual(["acctbb", ["zz9"]]);
    // Under org A's role, org B's account rows are invisible (RLS); the app role has no read on
    // the sealed keys at all, only the functions.
    const seenByA = await withOrg(pgx.app, a.org, (tx) =>
      queryRows<{ n: string }>(
        tx,
        sql`select count(*)::text as n from connector_accounts where org_id = ${b.org}::uuid`,
      ),
    );
    expect(seenByA).toEqual([{ n: "0" }]);
    // The list of one org shows its own account only.
    const mine = await app.request(ACCOUNTS, {
      headers: { Cookie: pb.cookie, "X-CSRF-Token": pb.csrf },
    });
    const seen = (await mine.json()) as { data: { host: string }[] };
    expect(seen.data.map((x) => x.host)).toEqual([HOST_2]);
    // An org id in the body is not a field: the body is closed, so it cannot name another org.
    store.seen.length = 0;
    const forged = await problemOf(await send(pb, body({ org_id: a.org })));
    expect([forged.status, forged.code]).toEqual([400, "validation_failed"]);
    expect(store.seen).toEqual([]);
    expect(await rows(a)).toEqual({ live: "1", all: "1", secrets: "1" });
  });

  it("is not there without the dependency: the generic 404, for a signed-in owner too, and no read", async () => {
    const { a, pa } = await pair();
    const bare = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      connectors: { key: SEAL, get: () => Promise.reject(new Error("unused")) },
    });
    const r = await send(pa, body(), undefined, bare);
    expect(r.status).toBe(404);
    expect(store.seen).toEqual([]);
    expect(await rows(a)).toEqual({ live: "0", all: "0", secrets: "0" });
  });

  it("a replayed connect is 409 and reads nothing; a revoked account is replaced; another provider does not count", async () => {
    const { a, pa } = await pair();
    const first = ConnectorAccount.parse(await (await send(pa, body())).json());
    store.seen.length = 0;
    const again = await problemOf(await send(pa, body()));
    expect([again.status, again.code]).toEqual([409, "connector_exists"]);
    expect(store.seen).toEqual([]);
    expect(await rows(a)).toEqual({ live: "1", all: "1", secrets: "1" });
    await revokeConnectorAccount(pgx.app, a.org, { userId: pa.user, accountId: first.id });
    const next = await send(pa, body({ label: "Again" }));
    expect(next.status).toBe(201);
    expect(await rows(a)).toEqual({ live: "1", all: "2", secrets: "1" });
  });

  it("two concurrent connects leave one live account; the other answer is 409", async () => {
    const { a, pa } = await pair();
    lookupDelayMs = 300;
    const [one, two] = await Promise.all([send(pa, body()), send(pa, body({ label: "Two" }))]);
    // Both got past the pre-check and read: the 409 below is the database's, not the pre-check's.
    expect(store.seen).toHaveLength(2);
    const got = [one.status, two.status].sort();
    expect(got).toEqual([201, 409]);
    const loser = one.status === 409 ? one : two;
    expect((await problemOf(loser)).code).toBe("connector_exists");
    expect(await rows(a)).toEqual({ live: "1", all: "1", secrets: "1" });
  });

  it("the key is absent from every answer, log line and stored row, refused answers included", async () => {
    const { a, pa } = await pair();
    const texts: string[] = [];
    // A refused key, an unavailable provider, a bad body, a wrong role and a second connect.
    store.replies.set(READ, { status: 401, body: JSON.stringify({ detail: KEY_A, key: KEY_A }) });
    const refusedKey = await send(pa, body());
    expect(refusedKey.status).toBe(422);
    texts.push(await refusedKey.text());
    store.replies.set(READ, { status: 500, body: KEY_A });
    const unavailable = await send(pa, body());
    texts.push(await unavailable.text());
    texts.push(await (await send(pa, body({ writes_acknowledged: false }))).text());
    texts.push(await (await send(pa, body({ audience_ids: ["BAD ID"] }))).text());
    texts.push(await (await send(pa, undefined, `{"secret": "${KEY_A}"`)).text());
    texts.push(await (await send(pa, body({ extra: KEY_A }))).text());
    store.replies.set(READ, ok("9a8b7c"));
    const good = await send(pa, body());
    texts.push(await good.text());
    texts.push(await (await send(pa, body())).text());
    await noKeyAnywhere(texts, a, KEY_A);
    // The stored key is the only place: sealed, with no plain text of it in any readable column.
    expect(leaks(await stored(a), KEY_A)).toBe(false);
  });

  it.each<[string, Reply | null, number, string]>([
    ["401", { status: 401, body: "{}" }, 422, "credential_refused"],
    ["403", { status: 403, body: "{}" }, 422, "credential_refused"],
    ["404", { status: 404, body: "{}" }, 422, "credential_refused"],
    ["an object without an account id", { status: 200, body: "{}" }, 422, "credential_refused"],
    ["an account id of the wrong form", ok("UPPER"), 422, "credential_refused"],
    ["an account id that is a number", { status: 200, body: '{"account_id":7}' }, 422, "credential_refused"], // prettier-ignore
    ["429", { status: 429, body: "{}" }, 503, "provider_unavailable"],
    ["500", { status: 500, body: "{}" }, 503, "provider_unavailable"],
    ["503", { status: 503, body: "{}" }, 503, "provider_unavailable"],
    ["a redirect", { status: 302, location: "https://evil.example/", body: "" }, 503, "provider_unavailable"], // prettier-ignore
    ["an answer that is not JSON", { status: 200, body: "<html>", type: "text/html" }, 503, "provider_unavailable"], // prettier-ignore
    ["an answer that is not an object", { status: 200, body: "[1]" }, 503, "provider_unavailable"],
    ["a cut-off answer", { status: 200, body: '{"account_id":"9a' }, 503, "provider_unavailable"],
    ["no answer in time", { status: 200, hang: true }, 503, "provider_unavailable"],
  ])("%s on the read is %i %s and stores nothing", async (_name, reply, status, code) => {
    const { a, pa } = await pair();
    const quick = make(SEAL, { timeoutMs: 400 });
    if (reply !== null) store.replies.set(READ, reply);
    const r = await problemOf(await send(pa, body(), undefined, quick));
    expect([r.status, r.code]).toEqual([status, code]);
    expect(store.seen.map((s) => s.url)).toEqual(["/3.0/?fields=account_id"]);
    expect(await rows(a)).toEqual({ live: "0", all: "0", secrets: "0" });
    await noKeyAnywhere([r.text], a, KEY_A);
  });

  it("a connection error is 503 provider_unavailable and stores nothing", async () => {
    const { a, pa } = await pair();
    // Nothing listens on port 1: the connection is refused at once.
    const lost = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      connectors: { key: SEAL, get: () => Promise.reject(new Error("unused")) },
      mailchimpConnect: {
        network: {
          devPrivateHosts: new Set([HOST_19]),
          env: { LEVYRAIL_ENV: "development" },
          ca: cert,
          timeoutMs: 1_000,
          lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
          devPort: 1,
        },
      },
    });
    const r = await problemOf(await send(pa, body(), undefined, lost));
    expect([r.status, r.code]).toEqual([503, "provider_unavailable"]);
    expect(await rows(a)).toEqual({ live: "0", all: "0", secrets: "0" });
  });

  it.each<[string, Record<string, unknown>]>([
    ["a key of another form", { secret: `${"0".repeat(32)}-eu1` }],
    ["a key with a path after its suffix", { secret: `${"0".repeat(32)}-us19/x` }],
    ["a key with a host after its suffix", { secret: `${"0".repeat(32)}-us19.evil.example` }],
    ["a key in upper case", { secret: `${"A".repeat(32)}-us19` }],
    ["a key that is a number", { secret: 7 }],
    ["no acknowledgement", { writes_acknowledged: undefined }],
    ["an acknowledgement of false", { writes_acknowledged: false }],
    ["an acknowledgement of the string true", { writes_acknowledged: "true" }],
    ["no audience", { audience_ids: [] }],
    ["21 audiences", { audience_ids: Array.from({ length: 21 }, (_v, i) => `a${String(i)}`) }],
    ["a repeated audience", { audience_ids: ["a1", "a1"] }],
    ["an audience id in upper case", { audience_ids: ["A1"] }],
    ["an audience id of 21 characters", { audience_ids: ["a".repeat(21)] }],
    ["an empty label", { label: "" }],
    ["a label of 81 characters", { label: "x".repeat(81) }],
    ["a label with a control character", { label: "a\u0007b" }],
    ["an unknown member", { host: "evil.example" }],
    ["a data center in the body", { data_center: "us1" }],
    ["a tenant in the body", { org_id: randomUUID() }],
  ])("%s is 400 validation_failed, with no read and nothing stored", async (_name, over) => {
    const { a, pa } = await pair();
    const r = await problemOf(await send(pa, body(over)));
    expect([r.status, r.code]).toEqual([400, "validation_failed"]);
    expect(store.seen).toEqual([]);
    expect(await rows(a)).toEqual({ live: "0", all: "0", secrets: "0" });
    expect(leaks(r.text, KEY_A)).toBe(false);
  });

  it("a body that is not JSON, or over 8 KiB, is 400 and makes no read", async () => {
    const { pa } = await pair();
    for (const raw of ["", "{", "[]", "null", JSON.stringify(body({ label: "x".repeat(9_000) }))]) {
      const r = await problemOf(await send(pa, undefined, raw));
      expect([r.status, r.code]).toEqual([400, "validation_failed"]);
    }
    expect(store.seen).toEqual([]);
  });

  it("a viewer or approver is 403 insufficient_role, an agent key 403 wrong_principal_kind, a person's key 403 session_required; none reads", async () => {
    const { a, pa } = await pair();
    for (const role of ["viewer", "approver"]) {
      const r = await problemOf(await send(await signIn(a, role), body()));
      expect([r.status, r.code]).toEqual([403, "insufficient_role"]);
      expect(r.text).toContain("admin");
    }
    const agent = (await createApiKey(pgx.admin, a.org, ["actions:write"], { pepper: PEPPER, agentId: a.agent })).key; // prettier-ignore
    const human = (await createApiKey(pgx.admin, a.org, ["actions:read"], { pepper: PEPPER, userId: a.user })).key; // prettier-ignore
    const byAgent = await problemOf(await call(app, "POST", PATH, agent, body()));
    expect([byAgent.status, byAgent.code]).toEqual([403, "wrong_principal_kind"]);
    const byHuman = await problemOf(await call(app, "POST", PATH, human, body()));
    expect([byHuman.status, byHuman.code]).toEqual([403, "session_required"]);
    expect((await call(app, "POST", PATH, "lr_test_nope_nope", body())).status).toBe(401);
    expect((await app.request(PATH, { method: "POST", body: JSON.stringify(body()) })).status).toBe(
      401,
    );
    const noCsrf = await problemOf(
      await app.request(PATH, {
        method: "POST",
        headers: { Cookie: pa.cookie, "Content-Type": "application/json" },
        body: JSON.stringify(body()),
      }),
    );
    expect([noCsrf.status, noCsrf.code]).toEqual([403, "csrf_failed"]);
    // An admin may connect.
    const admin = await signIn(a, "admin");
    expect((await send(admin, body())).status).toBe(201);
    expect(store.seen).toHaveLength(1);
  });

  it("a locked org is 403 account_locked and reads nothing; the other org is unaffected", async () => {
    const { a, b, pa, pb } = await pair();
    await pgx.admin.execute(
      sql`select * from set_account_lock(${a.org}::uuid, 'on', 'ops', 'test')`,
    );
    const r = await problemOf(await send(pa, body()));
    expect([r.status, r.code]).toEqual([403, "account_locked"]);
    expect(store.seen).toEqual([]);
    expect((await send(pb, body())).status).toBe(201);
    expect(await rows(a)).toEqual({ live: "0", all: "0", secrets: "0" });
    expect(await rows(b)).toEqual({ live: "1", all: "1", secrets: "1" });
  });

  it("no sealing key is 503 service_unavailable and reads nothing", async () => {
    const { a, pa } = await pair();
    const saved = process.env.LEVYRAIL_CONNECTOR_SECRET_KEY;
    delete process.env.LEVYRAIL_CONNECTOR_SECRET_KEY;
    try {
      const r = await problemOf(await send(pa, body(), undefined, make(null)));
      expect([r.status, r.code]).toEqual([503, "service_unavailable"]);
    } finally {
      if (saved !== undefined) process.env.LEVYRAIL_CONNECTOR_SECRET_KEY = saved;
    }
    expect(store.seen).toEqual([]);
    expect(await rows(a)).toEqual({ live: "0", all: "0", secrets: "0" });
  });

  it("shares the bucket of POST /v1/connectors/accounts: ten per org per hour, refused ones included, 429 after", async () => {
    const { a, b, pa, pb } = await pair();
    // Five refused posts to each route make ten hits of one bucket.
    await awaitSafeWindow();
    for (let i = 0; i < 5; i++) {
      expect((await send(pa, body({ writes_acknowledged: false }))).status).toBe(400);
      expect((await send(pa, { provider: "stripe" }, undefined, app, ACCOUNTS)).status).toBe(400);
    }
    const over = await problemOf(await send(pa, body()));
    expect([over.status, over.code]).toEqual([429, "rate_limited"]);
    const other = await problemOf(await send(pa, { provider: "stripe" }, undefined, app, ACCOUNTS));
    expect([other.status, other.code]).toEqual([429, "rate_limited"]);
    expect(store.seen).toEqual([]);
    expect(await rows(a)).toEqual({ live: "0", all: "0", secrets: "0" });
    // The count is the org's: the other org is not limited.
    expect((await send(pb, body())).status).toBe(201);
    expect(await rows(b)).toEqual({ live: "1", all: "1", secrets: "1" });
  });
});
