// REAL POSTGRES, docs/api-spec-v1.md §4.17: `GET /v1/onboarding` under role levyrail_app. Two
// tenants (A, B), each with its own agent, user, session and keys. What is proved: the answer is
// the session org's own and nobody else's, it matches its contract, a read needs no CSRF header,
// a key is refused by kind, and the request writes nothing.
import { randomUUID } from "node:crypto";
import { OnboardingResponse } from "@levyrail/contracts/api";
import { type ApiKeyScope, createApiKey, revokeApiKey, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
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
import { SESSION_COOKIE, newSessionSecret, sealSession } from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PEPPER, call } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const PATH = "/v1/onboarding";

describePg("onboarding route (api-spec §4.17, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signIn = async (t: DelegatedTenant): Promise<string> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`;
  };
  // The cookie alone: a read needs no CSRF header (§4.17).
  const read = async (cookie: string) => {
    const r = await app.request(PATH, { headers: { Cookie: cookie } });
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    return OnboardingResponse.parse(await r.json()).steps;
  };
  const key = async (t: DelegatedTenant, scopes: ApiKeyScope[], agent: boolean) =>
    (
      await createApiKey(pgx.admin, t.org, scopes, {
        pepper: PEPPER,
        ...(agent ? { agentId: t.agent } : { userId: t.user }),
      })
    ).key;
  const counts = (t: DelegatedTenant) =>
    queryRows<{ actions: string; keys: string }>(
      pgx.admin,
      sql`select (select count(*) from actions where org_id = ${t.org}::uuid)::text as actions,
                 (select count(*) from api_keys where org_id = ${t.org}::uuid)::text as keys`,
    );

  const pair = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `OnA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `OnB${k}`, 1_000_000n);
    // B has no live agent key at all: its steps must not turn true from A's keys.
    for (const id of b.keys) await withOrg(pgx.admin, b.org, (tx) => revokeApiKey(tx, id));
    return { a, b, ca: await signIn(a), cb: await signIn(b) };
  };

  it("each org reads its own steps: A's live agent key is not B's", async () => {
    const { a, ca, cb } = await pair();
    const sa = await read(ca);
    const sb = await read(cb);
    expect(sa).toEqual({
      agent_key: true,
      agent_called: false,
      sandbox_action: false,
      person_decided: false,
      chat_connected: false,
      policy_published: false,
    });
    expect(sb.agent_key).toBe(false);
    // A step goes back to false when the thing it names goes away; the other org does not move.
    for (const id of a.keys) await withOrg(pgx.admin, a.org, (tx) => revokeApiKey(tx, id));
    expect((await read(ca)).agent_key).toBe(false);
    expect(await read(cb)).toEqual(sb);
  });

  it("a read needs no CSRF header and writes nothing", async () => {
    const { a, ca } = await pair();
    const before = await counts(a);
    expect((await app.request(PATH, { headers: { Cookie: ca } })).status).toBe(200);
    expect(await counts(a)).toEqual(before);
  });

  it("no key is a session: an agent key by kind, a person's key as not a session", async () => {
    const { a, ca } = await pair();
    const agent = await key(a, ["actions:write", "actions:read"], true);
    const human = await key(a, ["actions:read", "policies:write"], false);
    const text = async (r: Response) => ({
      status: r.status,
      code: ((await r.json()) as { code?: string }).code,
    });
    expect(await text(await call(app, "GET", PATH, agent))).toEqual({
      status: 403,
      code: "wrong_principal_kind",
    });
    expect(await text(await call(app, "GET", PATH, human))).toEqual({
      status: 403,
      code: "session_required",
    });
    expect((await call(app, "GET", PATH, "lr_test_nope_nope")).status).toBe(401);
    expect((await app.request(PATH)).status).toBe(401);
    const both = await app.request(PATH, {
      headers: { Cookie: ca, Authorization: `Bearer ${human}` },
    });
    expect(await text(both)).toEqual({ status: 400, code: "ambiguous_credentials" });
  });

  it("an unknown query parameter is refused, and an invalid session is 401", async () => {
    const { ca } = await pair();
    const r = await app.request(`${PATH}?org_id=${randomUUID()}`, { headers: { Cookie: ca } });
    expect(r.status).toBe(400);
    const forged = await app.request(PATH, { headers: { Cookie: `${SESSION_COOKIE}=nope` } });
    expect(forged.status).toBe(401);
  });

  it("a locked account is 403 account_locked, by session and by key, and the other org is unaffected", async () => {
    const { a, ca, cb } = await pair();
    const human = await key(a, ["actions:read"], false);
    await pgx.admin.execute(
      sql`select * from set_account_lock(${a.org}::uuid, 'on', 'ops', 'test')`,
    );
    for (const r of [
      await app.request(PATH, { headers: { Cookie: ca } }),
      await call(app, "GET", PATH, human),
    ])
      expect([r.status, ((await r.json()) as { code?: string }).code]).toEqual([
        403,
        "account_locked",
      ]);
    expect((await app.request(PATH, { headers: { Cookie: cb } })).status).toBe(200);
  });
});
