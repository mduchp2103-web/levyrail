// REAL POSTGRES, F7-3 / ADR-005 §10: `POST /v1/api-keys {kind:"agent", trial:true}` makes a key that
// stops working 24 hours after it is made. The database half (0070: the expiry, the check, the key
// count, the audit event) has its own tests; this file proves the route half. Two tenants (A, B):
// the expiry is set by the server and shown in the answer and the list; an ordinary key and a
// person's key show `null`; `trial` is only a boolean, only on an agent key, and independent of a sandbox key;
// a refusal writes no key and no event; an expired key of A changes nothing for B.
import { createHmac, randomUUID } from "node:crypto";
import { CreateApiKeyResponse, ListApiKeysResponse } from "@levyrail/contracts/api";
import { apiKeys, verifyApiKey } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOrg } from "../../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../../src/auth/session-cookie.js";
import { createApp } from "../../src/index.js";

const SECRET = "s".repeat(40);
const PEPPER = "p".repeat(40);
const MAX = 5;

describePg("trial keys over POST /v1/api-keys (ADR-005 §10, real Postgres)", () => {
  let pg: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  interface Signed {
    cookie: string;
    csrf: string;
    org: string;
  }
  let a: Signed;
  let b: Signed;

  async function signIn(org: string, name: string): Promise<Signed> {
    const [person, user, id] = [randomUUID(), randomUUID(), randomUUID()];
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
  const make = (s: Signed, body: unknown) => req(s, "POST", "/v1/api-keys", body);
  const rowsOf = async (org: string) =>
    await pg.admin.select().from(apiKeys).where(eq(apiKeys.orgId, org));
  const created = async (org: string) =>
    (
      await queryRows<{ n: number }>(
        pg.admin,
        sql`select count(*)::int as n from auth_events where org_id = ${org}::uuid and kind = 'api_key_created'`,
      )
    )[0]?.n ?? -1;

  beforeAll(async () => {
    pg = await freshPostgres();
    app = createApp({
      db: pg.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      maxLiveKeys: MAX,
    });
    a = await signIn(await createOrg(pg.admin, "A", "seller"), "ann");
    b = await signIn(await createOrg(pg.admin, "B", "seller"), "bob");
  }, 120_000);
  afterAll(async () => {
    await pg.close();
  });

  it("a trial key: expires_at is 24 hours after created_at, set by the server, in the answer, the list and the audit event", async () => {
    const r = await make(a, { kind: "agent", agent_name: "install", trial: true });
    expect(r.status).toBe(201);
    const made = CreateApiKeyResponse.parse(await r.json());
    expect(made.expires_at).toBeTypeOf("string");
    expect(Date.parse(made.expires_at ?? "") - Date.parse(made.created_at)).toBe(24 * 3600 * 1000);
    const list = ListApiKeysResponse.parse(await (await req(a, "GET", "/v1/api-keys")).json());
    expect(list.data.find((k) => k.id === made.id)?.expires_at).toBe(made.expires_at);
    const seen = await verifyApiKey(pg.app, made.key, { pepper: PEPPER });
    expect(seen.agentId).toBeDefined(); // works now: not expired yet
    const ev = await queryRows<{ same: boolean }>(
      pg.admin,
      sql`select e.key_expires_at = k.expires_at as same from auth_events e join api_keys k on k.id = e.api_key_id where e.api_key_id = ${made.id}::uuid and e.kind = 'api_key_created'`,
    );
    expect(ev).toEqual([{ same: true }]);
    const plain = CreateApiKeyResponse.parse(
      await (await make(a, { kind: "agent", agent_name: "ordinary" })).json(),
    );
    expect(
      await queryRows<{ none: boolean }>(
        pg.admin,
        sql`select key_expires_at is null as none from auth_events where api_key_id = ${plain.id}::uuid and kind = 'api_key_created'`,
      ),
    ).toEqual([{ none: true }]);
    // The secret appears in the answer only, never in the list.
    expect(JSON.stringify(list)).not.toContain(made.key);
  });

  it("a key may be both a trial key and a sandbox key (ADR-014 B-Q4: the two are independent)", async () => {
    const r = await make(a, { kind: "agent", agent_name: "both", trial: true, sandbox: true });
    expect(r.status).toBe(201);
    const made = CreateApiKeyResponse.parse(await r.json());
    expect(made).toMatchObject({ kind: "agent", sandbox: true });
    expect(Date.parse(made.expires_at ?? "") - Date.parse(made.created_at)).toBe(24 * 3600 * 1000);
    const seen = await verifyApiKey(pg.app, made.key, { pepper: PEPPER });
    expect(seen.sandbox).toBe(true);
  });

  it("an ordinary agent key, one with trial:false and a person's key show no expires_at", async () => {
    const plain = CreateApiKeyResponse.parse(
      await (await make(b, { kind: "agent", agent_name: "plain" })).json(),
    );
    const off = CreateApiKeyResponse.parse(
      await (await make(b, { kind: "agent", agent_name: "off", trial: false })).json(),
    );
    const human = CreateApiKeyResponse.parse(await (await make(b, { kind: "human" })).json());
    expect([plain.expires_at, off.expires_at, human.expires_at]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    const list = ListApiKeysResponse.parse(await (await req(b, "GET", "/v1/api-keys")).json());
    expect(list.data.map((k) => k.expires_at)).toEqual([undefined, undefined, undefined]);
    expect(list.data.every((k) => !("expires_at" in k))).toBe(true);
  });

  it.each([
    ["a person's key with trial", { kind: "human", trial: true }],
    ["a string", { kind: "agent", agent_name: "t1", trial: "true" }],
    ["a number", { kind: "agent", agent_name: "t2", trial: 1 }],
    ["null", { kind: "agent", agent_name: "t3", trial: null }],
    // ADR-005 §10 item 2: the client chooses nothing about the time.
    [
      "an expires_at chosen by the client",
      { kind: "agent", agent_name: "t4", trial: true, expires_at: "2099-01-01T00:00:00Z" },
    ],
    ["a lifetime in hours", { kind: "agent", agent_name: "t5", trial: true, ttl_hours: 720 }],
  ])("refuses %s with 400 validation_failed: no key, no audit event", async (_name, body) => {
    const [keys, events] = [(await rowsOf(a.org)).length, await created(a.org)];
    const r = await make(a, body);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { code: string }).code).toBe("validation_failed");
    expect([(await rowsOf(a.org)).length, await created(a.org)]).toEqual([keys, events]);
  });

  it("an expired trial key of A is refused like a revoked one and is still listed; B is unchanged", async () => {
    const made = CreateApiKeyResponse.parse(
      await (await make(a, { kind: "agent", agent_name: "old", trial: true })).json(),
    );
    const before = ListApiKeysResponse.parse(await (await req(b, "GET", "/v1/api-keys")).json());
    // Written by the owner as made 25 hours ago, the only way a test can age a key (0070 makes
    // `expires_at` immutable for every role the runtime can use).
    const prefix = "lr_test_zz00aged";
    const secret = "A".repeat(43);
    const hash = createHmac("sha256", PEPPER).update(secret, "utf8").digest("hex");
    await pg.admin.execute(sql`
      insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, created_at, expires_at)
      select gen_random_uuid(), ${a.org}::uuid, ${prefix}, ${hash}, array['actions:write','actions:read','receipts:read'], agent_id,
             now() - interval '25 hours', now() - interval '1 hour'
      from api_keys where id = ${made.id}::uuid`);
    await expect(
      verifyApiKey(pg.app, `${prefix}_${secret}`, { pepper: PEPPER }),
    ).rejects.toMatchObject({ reason: "expired" });
    const list = ListApiKeysResponse.parse(await (await req(a, "GET", "/v1/api-keys")).json());
    const stamps = list.data.map((k) => k.expires_at ?? null);
    expect(stamps.some((t) => t !== null && Date.parse(t) < Date.now())).toBe(true);
    const after = ListApiKeysResponse.parse(await (await req(b, "GET", "/v1/api-keys")).json());
    expect(after).toEqual(before);
    // The live key of A still works.
    expect((await verifyApiKey(pg.app, made.key, { pepper: PEPPER })).orgId).toBe(a.org);

    // Over HTTP (ADR-005 §10 item 3): the expired key gets the same 401, the same body, as a revoked key.
    const bearer = (key: string) =>
      app.request("/v1/actions", { headers: { Authorization: `Bearer ${key}` } });
    const toRevoke = CreateApiKeyResponse.parse(
      await (await make(a, { kind: "agent", agent_name: "revoked" })).json(),
    );
    expect((await req(a, "POST", `/v1/api-keys/${toRevoke.id}/revoke`)).status).toBe(200);
    const [expired, revoked, live] = await Promise.all([
      bearer(`${prefix}_${secret}`),
      bearer(toRevoke.key),
      bearer(made.key),
    ]);
    expect([expired.status, revoked.status]).toEqual([401, 401]);
    expect(await expired.text()).toBe(await revoked.text());
    expect(live.status).not.toBe(401);

    // §10 item 5: an expired key does not count toward the limit (MAX 5): A holds 4 live keys and
    // the expired one, so one more is made and the next one is refused.
    expect((await make(a, { kind: "agent", agent_name: "fill" })).status).toBe(201);
    const full = await make(a, { kind: "agent", agent_name: "over" });
    expect(full.status).toBe(409);
    expect(((await full.json()) as { code: string }).code).toBe("key_limit_reached");
  });
});
