// LEV-012 A6: GET and POST /v1/kill-switch (docs/api-spec-v1.md §4.6; ADR-008 §2.5; docs/lev-012/
// spec.md §5.1). PGlite, all migrations. Two tenants (A, B) and an agency P above A: the org is
// always the credential's, a person sets it, a tenant reads its own switches and whether the
// global one is on, never a reason. The setter's busy answer is in kill-switch-busy.test.ts.
import { randomUUID } from "node:crypto";
import { KillSwitchRecord, KillSwitchStatus } from "@levyrail/contracts/api";
import { apiKeys, killSwitches } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { GENERIC_NOT_FOUND } from "../src/routes/actions.js";
import { PEPPER, T0, call, setupActions } from "./actions-harness.js";

const SECRET = "s".repeat(40);
let t: Awaited<ReturnType<typeof setupActions>>;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  t = await setupActions();
  app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    cmsReader: t.cms,
    now: () => T0,
    session: { sessionSecret: SECRET },
    logger: { error: () => undefined },
  });
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const person = (
  o: Org,
  scopes: ("kill_switch:write" | "actions:read")[] = ["kill_switch:write", "actions:read"],
) => t.key(o.org, scopes, { userId: o.user });
const setOrg = (key: string, state: "on" | "off", reason = "incident") =>
  call(app, "POST", "/v1/kill-switch", key, { scope: "org", state, reason });
const status = async (key: string) => {
  const r = await call(app, "GET", "/v1/kill-switch", key);
  expect(r.status).toBe(200);
  return KillSwitchStatus.parse(await r.json());
};
/** An API key row of the org (an agent key), as a target of a key switch. */
async function agentKeyId(o: Org): Promise<string> {
  const key = await t.agentKey(o);
  const prefix = /^(lr_(?:test|live)_[0-9a-z]{8})_/.exec(key)?.[1] ?? "";
  const [row] = await t.db
    .select({ id: apiKeys.id })
    .from(apiKeys)
    .where(eq(apiKeys.prefix, prefix));
  if (row === undefined) throw new Error("no key row");
  return row.id;
}

// The agency above A holds no key of A: its person gets the generic 404 for A's key, and sees
// none of A's keys in its own status (review of #527, 7).
describe("an agency above a client", () => {
  it("cannot target the client's key, and the key stays on", async () => {
    const keyOfA = await agentKeyId(t.A);
    const res = await call(app, "POST", "/v1/kill-switch", await person(t.P), {
      scope: "api_key",
      api_key_id: keyOfA,
      state: "on",
      reason: "not mine",
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(GENERIC_NOT_FOUND);
    expect((await status(await person(t.A))).api_keys).toEqual([]);
    expect((await status(await person(t.P))).api_keys).toEqual([]);
  });
});

describe("who may use it", () => {
  it("no credential is 401; an agent key and a person without the scope are 403 on POST; any key reads", async () => {
    const noCredential = await app.request("/v1/kill-switch", { method: "GET" });
    expect(noCredential.status).toBe(401);
    const agent = await t.agentKey(t.A);
    const post = await call(app, "POST", "/v1/kill-switch", agent, {
      scope: "org",
      state: "on",
      reason: "x",
    });
    expect(post.status).toBe(403);
    expect((await json(post)).code).toBe("forbidden_scope");
    const withoutScope = await call(
      app,
      "POST",
      "/v1/kill-switch",
      await person(t.A, ["actions:read"]),
      {
        scope: "org",
        state: "on",
        reason: "x",
      },
    );
    expect(withoutScope.status).toBe(403);
    // nothing changed
    expect((await status(agent)).org).toEqual({ state: "off", since: null });
    // reading needs actions:read: an agent key and a person both have it
    expect((await call(app, "GET", "/v1/kill-switch", await person(t.A))).status).toBe(200);
  });
});

describe("the org switch", () => {
  it("is set by a person of the org, shown to its keys, and not to another tenant", async () => {
    const res = await setOrg(await person(t.A), "on", "incident 12");
    expect(res.status).toBe(201);
    const body = KillSwitchRecord.parse(await res.json());
    expect(body).toMatchObject({
      scope: "org",
      api_key_id: null,
      state: "on",
      reason: "incident 12",
    });
    const own = await status(await t.agentKey(t.A));
    expect(own.org).toEqual({ state: "on", since: body.occurred_at, set_by: "person", rule: null });
    expect(own.global).toEqual({ state: "off" });
    // B reads its own: off, nothing of A's. The agency above A sees its own only.
    expect((await status(await t.agentKey(t.B))).org).toEqual({ state: "off", since: null });
    expect((await status(await person(t.P))).org).toEqual({ state: "off", since: null });
    expect(JSON.stringify(await status(await person(t.B)))).not.toContain("incident 12");
  });

  it("the same state again shows the stored row, not the new reason; off on a switch never set is 200 and writes nothing", async () => {
    const key = await person(t.A);
    const first = await json(await setOrg(key, "on", "first"));
    const again = await setOrg(key, "on", "second");
    expect(again.status).toBe(201);
    expect(await json(again)).toEqual(first);
    const never = await setOrg(await person(t.B), "off", "no-op");
    expect(never.status).toBe(200);
    expect(await json(never)).toMatchObject({ scope: "org", state: "off", reason: "no-op" });
    expect(await t.db.select().from(killSwitches).where(eq(killSwitches.orgId, t.B.org))).toEqual(
      [],
    );
  });

  it("a reason that is 500 characters after NFC is accepted and stored composed (review of #527, S1)", async () => {
    // "e" + U+0301 twice per character before NFC: 1000 code points that are 500 characters.
    const decomposed = "e\u0301".repeat(500);
    const key = await person(t.A);
    const res = await setOrg(key, "on", decomposed);
    expect(res.status).toBe(201);
    expect((await json(res)).reason).toBe("\u00e9".repeat(500));
    const [row] = await t.db.select().from(killSwitches).where(eq(killSwitches.orgId, t.A.org));
    expect(row?.reason).toBe("\u00e9".repeat(500));
    // 501 composed characters stay refused.
    expect((await setOrg(await person(t.B), "on", "\u00e9".repeat(501))).status).toBe(400);
  });

  it("the org comes from the credential: a body naming an org is refused", async () => {
    const res = await call(app, "POST", "/v1/kill-switch", await person(t.A), {
      scope: "org",
      state: "on",
      reason: "x",
      org_id: t.B.org,
    });
    expect(res.status).toBe(400);
    expect((await status(await person(t.B))).org.state).toBe("off");
    expect((await status(await person(t.A))).org.state).toBe("off");
  });
});

describe("a key switch", () => {
  it("names a key of the org; another org's key and an unknown id are the generic 404, byte for byte", async () => {
    const a1 = await agentKeyId(t.A);
    const key = await person(t.A);
    const ok = await call(app, "POST", "/v1/kill-switch", key, {
      scope: "api_key",
      api_key_id: a1,
      state: "on",
      reason: "leaked",
    });
    expect(ok.status).toBe(201);
    expect(KillSwitchRecord.parse(await ok.json())).toMatchObject({
      scope: "api_key",
      api_key_id: a1,
    });
    const own = await status(key);
    expect(own.api_keys.map((k) => [k.api_key_id, k.state])).toEqual([[a1, "on"]]);
    const [b1] = [await agentKeyId(t.B)];
    const bodies: string[] = [];
    for (const id of [b1, randomUUID()]) {
      const res = await call(app, "POST", "/v1/kill-switch", key, {
        scope: "api_key",
        api_key_id: id,
        state: "on",
        reason: "x",
      });
      expect(res.status).toBe(404);
      bodies.push(await res.text());
    }
    expect(bodies[0]).toBe(bodies[1]);
    expect(JSON.parse(bodies[0] ?? "{}")).toEqual(GENERIC_NOT_FOUND);
    expect((await status(await person(t.B))).api_keys).toEqual([]);
  });
});

describe("the body", () => {
  it("is validated: scope and key go together, the reason is text a person can read, nothing else", async () => {
    const key = await person(t.A);
    const a1 = await agentKeyId(t.A);
    const post = (body: unknown) => call(app, "POST", "/v1/kill-switch", key, body);
    const refused: unknown[] = [
      { scope: "org", api_key_id: a1, state: "on", reason: "x" },
      { scope: "api_key", state: "on", reason: "x" },
      { scope: "global", state: "on", reason: "x" },
      { scope: "org", state: "maybe", reason: "x" },
      { scope: "org", state: "on", reason: "" },
      { scope: "org", state: "on", reason: "   " },
      { scope: "org", state: "on", reason: "x".repeat(501) },
      { scope: "org", state: "on", reason: "x", extra: 1 },
      { scope: "org", state: "on" },
      { scope: "org", state: "on", reason: "a key lr_live_abcd1234_" + "x".repeat(43) },
    ];
    for (const body of refused) {
      const res = await post(body);
      expect([JSON.stringify(body).slice(0, 60), res.status]).toEqual([
        JSON.stringify(body).slice(0, 60),
        400,
      ]);
    }
    const nullKey = await post({
      scope: "org",
      api_key_id: null,
      state: "on",
      reason: "a client may send back what it read",
    });
    expect(nullKey.status).toBe(201);
    expect((await status(key)).org.state).toBe("on");
  });
});

describe("the global switch", () => {
  it("shows as global on to every tenant, with nothing else", async () => {
    await t.db.execute(sql`select set_global_kill_switch('on', 'ops:test', 'maintenance')`);
    for (const o of [t.A, t.B, t.P]) {
      const s = await status(await person(o));
      expect(s.global).toEqual({ state: "on" });
      expect(JSON.stringify(s)).not.toContain("maintenance");
    }
  });
});

describe("a dashboard session", () => {
  /** A person with a session in the org, inserted as the owner (the sign-in flow is C2's). */
  async function signIn(org: string, name: string) {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await t.db.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`${name}@example.com`})`,
    );
    await t.db.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${org}::uuid, ${name}, ${personId}::uuid)`,
    );
    await t.db.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
    };
  }

  it("sets and reads its own org's switch with the CSRF token; without it, 403 csrf_failed", async () => {
    const s = await signIn(t.A.org, "ann");
    const send = (csrf: string | null) =>
      app.request("/v1/kill-switch", {
        method: "POST",
        headers: {
          Cookie: s.cookie,
          "Content-Type": "application/json",
          ...(csrf === null ? {} : { "X-CSRF-Token": csrf }),
        },
        body: JSON.stringify({ scope: "org", state: "on", reason: "from the dashboard" }),
      });
    const refused = await send(null);
    expect(refused.status).toBe(403);
    expect((await json(refused)).code).toBe("csrf_failed");
    expect((await status(await person(t.A))).org.state).toBe("off");
    expect((await send(s.csrf)).status).toBe(201);
    const read = await app.request("/v1/kill-switch", { headers: { Cookie: s.cookie } });
    expect(KillSwitchStatus.parse(await read.json()).org.state).toBe("on");
    expect((await status(await person(t.B))).org.state).toBe("off");
  });
});
