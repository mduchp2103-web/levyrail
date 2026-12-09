// REAL POSTGRES, ADR-014 §2.1 and api-spec §4.16: `POST /v1/api-keys {kind:"agent", sandbox:true}`
// makes a sandbox key; the answer and the list say so. Two tenants (A, B) under the runtime role.
// What is proved: the flag is only `true`, only on an agent key, set once from the body of a
// signed-in session (never inferred), counted by the same key limit, kept inside the session's
// org, and read back by the key's own verification (what every agent route will see).
import { randomUUID } from "node:crypto";
import { ApiKeyV1, CreateApiKeyResponse, ListApiKeysResponse } from "@levyrail/contracts/api";
import { apiKeys, verifyApiKey } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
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
const PEPPER = "p".repeat(40);
const MAX = 4;

describePg("sandbox keys over POST /v1/api-keys (ADR-014 §2.1, real Postgres)", () => {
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
  /** The flag of a key as the contract says it: on an agent key only (a human key has none). */
  const flagOf = (k: ApiKeyV1 | CreateApiKeyResponse) =>
    k.kind === "agent" ? k.sandbox : undefined;
  const make = (s: Signed, body: unknown) => req(s, "POST", "/v1/api-keys", body);
  const rowsOf = async (org: string) =>
    await pg.admin.select().from(apiKeys).where(eq(apiKeys.orgId, org));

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

  it("makes a sandbox agent key: answered, stored, listed and verified as a sandbox key", async () => {
    const r = await make(a, { kind: "agent", agent_name: "trial", sandbox: true });
    expect(r.status).toBe(201);
    const made = CreateApiKeyResponse.parse(await r.json());
    expect(made).toMatchObject({ kind: "agent", agent_name: "trial", sandbox: true });
    const [row] = await rowsOf(a.org);
    expect([row?.id, row?.sandbox]).toEqual([made.id, true]);
    const list = ListApiKeysResponse.parse(await (await req(a, "GET", "/v1/api-keys")).json());
    expect(list.data.map((k) => [k.id, flagOf(k)])).toEqual([[made.id, true]]);
    // What every agent route will read: the key's own verification says it is a sandbox key.
    const seen = await verifyApiKey(pg.app, made.key, { pepper: PEPPER });
    expect(seen.sandbox).toBe(true);
    expect(seen.agentId).toBeDefined();
  });

  it("a key without the flag is a real key: sandbox false in the answer and the list, absent when verified", async () => {
    const r = await make(a, { kind: "agent", agent_name: "real" });
    expect(r.status).toBe(201);
    const made = CreateApiKeyResponse.parse(await r.json());
    expect(flagOf(made)).toBe(false);
    const list = ListApiKeysResponse.parse(await (await req(a, "GET", "/v1/api-keys")).json());
    expect(flagOf(list.data.find((k) => k.id === made.id) as ApiKeyV1)).toBe(false);
    expect((await verifyApiKey(pg.app, made.key, { pepper: PEPPER })).sandbox).toBeUndefined();
    // A human key never has the flag, in the answer or the list.
    const h = CreateApiKeyResponse.parse(await (await make(b, { kind: "human" })).json());
    expect(flagOf(h)).toBeUndefined();
    const hl = ApiKeyV1.parse(
      ((await (await req(b, "GET", "/v1/api-keys")).json()) as { data: unknown[] }).data[0],
    );
    expect([hl.kind, "sandbox" in hl, "sandbox" in h]).toEqual(["human", false, false]);
  });

  it.each([
    ["a human key with the flag", { kind: "human", sandbox: true }],
    ["false (the flag is only ever true)", { kind: "agent", agent_name: "x1", sandbox: false }],
    ["a string", { kind: "agent", agent_name: "x2", sandbox: "true" }],
    ["a number", { kind: "agent", agent_name: "x3", sandbox: 1 }],
    ["null", { kind: "agent", agent_name: "x4", sandbox: null }],
  ])("refuses %s with 400 validation_failed and writes nothing", async (_name, body) => {
    const before = (await rowsOf(a.org)).length;
    const r = await make(a, body);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { code: string }).code).toBe("validation_failed");
    expect((await rowsOf(a.org)).length).toBe(before);
  });

  it("the contract: an agent key with the flag parses, one without it is refused, a person's key never carries it", () => {
    const common = {
      id: randomUUID(),
      prefix: "lr_test_ab12cd34",
      scopes: ["actions:write", "actions:read", "receipts:read"],
      created_at: "2026-12-09T00:00:00.000Z",
      revoked_at: null,
    };
    const agent = { ...common, kind: "agent", agent_name: "trial" };
    expect(ApiKeyV1.safeParse({ ...agent, sandbox: true }).success).toBe(true);
    expect(ApiKeyV1.safeParse({ ...agent, sandbox: false }).success).toBe(true);
    expect(ApiKeyV1.safeParse(agent).success).toBe(false); // never inferred: the flag is always said
    const human = {
      ...common,
      kind: "human",
      scopes: [
        "actions:read",
        "receipts:read",
        "approvals:decide",
        "policies:write",
        "kill_switch:write",
      ],
      user: { id: randomUUID(), display_name: null },
    };
    expect(ApiKeyV1.safeParse(human).success).toBe(true);
    for (const flag of [true, false]) expect(ApiKeyV1.safeParse({ ...human, sandbox: flag }).success).toBe(false); // prettier-ignore
  });

  it("a sandbox key counts toward the same key limit", async () => {
    const c = await signIn(await createOrg(pg.admin, "C", "seller"), "cat");
    for (let i = 0; i < MAX - 1; i++)
      expect((await make(c, { kind: "agent", agent_name: `r${String(i)}` })).status).toBe(201);
    expect((await make(c, { kind: "agent", agent_name: "s", sandbox: true })).status).toBe(201);
    const over = await make(c, { kind: "agent", agent_name: "s2", sandbox: true });
    expect(over.status).toBe(409);
    expect(((await over.json()) as { code: string }).code).toBe("key_limit_reached");
  });

  it("stays inside the session's org: the other tenant neither lists nor revokes it", async () => {
    const made = CreateApiKeyResponse.parse(
      await (await make(a, { kind: "agent", agent_name: "own", sandbox: true })).json(),
    );
    const theirs = ListApiKeysResponse.parse(await (await req(b, "GET", "/v1/api-keys")).json());
    expect(theirs.data.some((k) => k.id === made.id)).toBe(false);
    expect((await req(b, "POST", `/v1/api-keys/${made.id}/revoke`)).status).toBe(404);
    // The body names no tenant: a sandbox key is made in the session's org whatever the body says.
    const r = await make(b, { kind: "agent", agent_name: "bobs", sandbox: true, org_id: a.org });
    expect(r.status).toBe(400);
  });
});
