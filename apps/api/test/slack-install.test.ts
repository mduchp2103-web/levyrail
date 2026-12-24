// api-spec §4.15 (F2 §6): the Slack installation routes on a fake store (no database), a fake
// session gate, a fake seal and a fake Slack behind the injected `fetch`, which records every call.
// Two orgs (A, B), each with its own user and session.
import type { SealedSecret } from "@levyrail/db";
import type { FetchLike } from "@levyrail/oauth-core";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/auth.js";
import {
  type SlackInstallDeps,
  type SlackInstallStore,
  type SlackSealBinding,
  registerSlackInstallRoutes,
} from "../src/routes/slack-install.js";
import type { ActiveSession } from "../src/routes/signed-in.js";

const ORIGIN = "https://app.levyrail.test";
const CLIENT = { clientId: "1234567890.0987654321", clientSecret: "slack-secret-0123456789" };
const TOKEN = "xoxb-111-222-tokenNeverShown";
const A = { org: "org-a", user: "user-a", session: "sess-a", team: "T0AAA" };
const B = { org: "org-b", user: "user-b", session: "sess-b", team: "T0BBB" };
type Tenant = typeof A;

type Flow = Parameters<SlackInstallStore["begin"]>[1] & { orgId: string; consumed: boolean };
type Row = { id: string; orgId: string; teamId: string; installedAt: Date; revoked: boolean };

let flows = new Map<string, Flow>();
let rows: Row[] = [];
let sealedFor: { binding: SlackSealBinding; token: string }[] = [];
let stored: SealedSecret[] = [];
let revokes: { orgId: string; userId: string; installationId: string }[] = [];
let ended = new Set<string>();
let fetched: string[] = [];
let grant: Record<string, unknown> = {};
let slackStatus = 200;
let logged: unknown[] = [];
let completeThrows = false;
let sealThrows = false;
let finds = 0;
let begins = 0;

const liveOf = (orgId: string) => rows.find((r) => r.orgId === orgId && !r.revoked);
/** A fake of C1's functions with their stated meaning (packages/db/src/chat/slack.ts, 0091). */
const store: SlackInstallStore = {
  begin: (orgId, f) => {
    begins++;
    if (ended.has(f.sessionId)) return Promise.resolve("not_allowed");
    if (liveOf(orgId) !== undefined) return Promise.resolve("org_has_installation");
    flows.set(f.stateHash, { ...f, orgId, consumed: false });
    return Promise.resolve("begun");
  },
  find: (hash) => {
    finds++;
    const f = flows.get(hash);
    return Promise.resolve(f === undefined || f.consumed ? null : { orgId: f.orgId });
  },
  complete: (input) => {
    if (completeThrows) return Promise.reject(new Error(`db down ${TOKEN}`));
    const f = flows.get(input.stateHash);
    if (f === undefined || f.consumed) return Promise.resolve("flow_invalid");
    if (f.orgId !== input.orgId) throw new Error("not the flow's org");
    f.consumed = true;
    if (ended.has(f.sessionId)) return Promise.resolve("not_allowed");
    if (liveOf(f.orgId) !== undefined) return Promise.resolve("org_has_installation");
    if (rows.some((r) => r.teamId === input.teamId && !r.revoked))
      return Promise.resolve("team_taken");
    rows.push({
      id: input.id,
      orgId: f.orgId,
      teamId: input.teamId,
      installedAt: new Date("2026-12-09T10:00:00.000Z"),
      revoked: false,
    });
    stored.push(input.sealed);
    return Promise.resolve("installed");
  },
  live: (orgId) => {
    const r = liveOf(orgId);
    return Promise.resolve(
      r === undefined ? null : { id: r.id, teamId: r.teamId, installedAt: r.installedAt },
    );
  },
  revoke: (orgId, input) => {
    revokes.push({ orgId, ...input });
    const r = rows.find((x) => x.id === input.installationId && x.orgId === orgId);
    if (r === undefined) return Promise.reject(new Error("not_found"));
    r.revoked = true;
    return Promise.resolve();
  },
};
const fetch: FetchLike = (url) => {
  fetched.push(url);
  return Promise.resolve({
    status: slackStatus,
    text: () => Promise.resolve(JSON.stringify(grant)),
  });
};
/** The session gate's fake: `Cookie: sid=<session>` is that tenant's live session. */
const signedIn: SlackInstallDeps["signedIn"] = (c) => {
  const t = [A, B].find((x) => (c.req.header("Cookie") ?? "").includes(`sid=${x.session}`));
  if (t === undefined) return Promise.resolve(new Response(null, { status: 401 }));
  return Promise.resolve({
    kind: "active",
    sessionId: t.session,
    secretHash: "h",
    session: { orgId: t.org, userId: t.user, role: "owner" },
  } as ActiveSession);
};
const app = new Hono<Env>();
registerSlackInstallRoutes(app, {
  client: CLIENT,
  store,
  fetch,
  appOrigin: ORIGIN,
  signedIn,
  sealInstallation: (binding, token) => {
    // A failing seal may carry what it was given: the route must never log it.
    if (sealThrows) throw new Error(`cannot seal ${token}`);
    sealedFor.push({ binding, token });
    return { keyId: "k1", nonce: Buffer.alloc(12), ciphertext: Buffer.alloc(17, 1) };
  },
  logger: { error: (...a: unknown[]) => void logged.push(a) },
});

const grantFor = (team: string) => ({
  ok: true,
  token_type: "bot",
  access_token: TOKEN,
  scope: "chat:write,im:write,im:history",
  team: { id: team },
  enterprise: null,
  is_enterprise_install: false,
  authed_user: { id: "U0123" },
});

beforeEach(() => {
  flows = new Map();
  rows = [];
  sealedFor = [];
  stored = [];
  revokes = [];
  ended = new Set();
  fetched = [];
  grant = grantFor(A.team);
  slackStatus = 200;
  logged = [];
  completeThrows = false;
  sealThrows = false;
  finds = 0;
  begins = 0;
});

const session = (t: Tenant | null, method: string, path: string) =>
  app.request(path, { method, headers: t === null ? {} : { Cookie: `sid=${t.session}` } });
const start = (t: Tenant | null) => session(t, "POST", "/v1/chat/slack/install");
/** `start` with a body: the route takes none (api-spec §4.15), an empty one or `{}` only. */
const startWith = (t: Tenant, body: string) =>
  app.request("/v1/chat/slack/install", {
    method: "POST",
    headers: { Cookie: `sid=${t.session}`, "Content-Type": "application/json" },
    body,
  });
/** Starts a flow; answers its state, the binding cookie and the consent page. */
const begun = async (t: Tenant) => {
  const r = await start(t);
  expect(r.status).toBe(200);
  expect(r.headers.get("Cache-Control")).toBe("no-store");
  const { authorize_url } = (await r.json()) as { authorize_url: string };
  const state = new URL(authorize_url).searchParams.get("state") ?? "";
  const header = r.headers.get("Set-Cookie") ?? "";
  // The whole binding cookie: host-only, script-proof, HTTPS only, sent on Slack's top-level GET.
  expect(header).toBe(
    `__Host-levyrail_oauth=${state}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
  );
  const cookie = header.split(";")[0] ?? "";
  return { state, cookie, authorize_url };
};
const callback = async (query: Record<string, string>, cookie: string | null) => {
  const r = await app.request(
    `/v1/chat/slack/install/callback?${new URLSearchParams(query).toString()}`,
    { headers: cookie === null ? {} : { Cookie: cookie } },
  );
  expect(r.status).toBe(303);
  expect(r.headers.get("Set-Cookie")).toMatch(/^__Host-levyrail_oauth=; Path=\/; Max-Age=0;/);
  const at = r.headers.get("Location") ?? "";
  expect(at.startsWith(`${ORIGIN}/settings/notifications?`)).toBe(true);
  expect(at).not.toContain(TOKEN);
  return at.slice(`${ORIGIN}/settings/notifications`.length);
};
const install = async (t: Tenant) => {
  const { state, cookie } = await begun(t);
  return callback({ code: "c1", state }, cookie);
};
const read = async (t: Tenant) => {
  const r = await session(t, "GET", "/v1/chat/slack/installation");
  expect(r.status).toBe(200);
  expect(r.headers.get("Cache-Control")).toBe("no-store");
  return (await r.json()) as { installation: { id: string; team_id: string } | null };
};

describe("Slack installation (api-spec §4.15, fake store)", () => {
  it("start: the flow is the session's org and user; the consent page asks the bot scopes only", async () => {
    const { state, authorize_url } = await begun(A);
    const u = new URL(authorize_url);
    expect(u.origin + u.pathname).toBe("https://slack.com/oauth/v2/authorize");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: CLIENT.clientId,
      scope: "chat:write,im:write,im:history",
      redirect_uri: `${ORIGIN}/v1/chat/slack/install/callback`,
      state,
    });
    expect([...flows.keys()]).not.toContain(state); // only the hash is stored
    expect([...flows.values()]).toMatchObject([
      { orgId: A.org, userId: A.user, sessionId: A.session, ttlSeconds: 600 },
    ]);
  });

  it("start: the gate's refusal, 409 with a live installation, 403 when the session ended", async () => {
    expect((await start(null)).status).toBe(401);
    expect(await install(A)).toBe("?slack=installed");
    const r = await start(A);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { code: string }).code).toBe("slack_already_installed");
    ended.add(B.session);
    const locked = await start(B);
    expect(locked.status).toBe(403);
    expect(((await locked.json()) as { code: string }).code).toBe("account_locked");
    expect(flows.size).toBe(1);
  });

  it("start: no body; anything but an empty body or {} is 400 validation_failed, nothing begun", async () => {
    for (const body of [
      `{"org_id":"${B.org}"}`,
      `{"user_id":"${B.user}"}`,
      "[]",
      "null",
      "not json",
      `{"pad":"${"x".repeat(2048)}"}`,
    ]) {
      const r = await startWith(A, body);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { code: string }).code).toBe("validation_failed");
      expect(r.headers.get("Set-Cookie")).toBeNull();
    }
    expect(begins).toBe(0);
    expect(flows.size).toBe(0);
    for (const body of ["", "{}", " { } "]) expect((await startWith(A, body)).status).toBe(200);
    expect([...flows.values()].map((f) => f.orgId)).toEqual([A.org, A.org, A.org]);
  });

  it("callback: one exchange; the token is sealed for the flow's org, installation and team", async () => {
    const b = await begun(B); // B's flow is untouched by A's install
    expect(await install(A)).toBe("?slack=installed");
    expect(fetched).toEqual(["https://slack.com/api/oauth.v2.access"]);
    expect(rows).toMatchObject([{ orgId: A.org, teamId: A.team }]);
    expect(sealedFor).toEqual([
      { binding: { orgId: A.org, installationId: rows[0]?.id, teamId: A.team }, token: TOKEN },
    ]);
    expect(stored).toHaveLength(1);
    expect((await read(A)).installation).toEqual({
      id: rows[0]?.id,
      team_id: A.team,
      installed_at: "2026-12-09T10:00:00.000Z",
    });
    expect((await read(B)).installation).toBeNull();
    expect(flows.get([...flows.keys()][0] ?? "")?.consumed).toBe(false);
    grant = grantFor(B.team);
    expect(await callback({ code: "c2", state: b.state }, b.cookie)).toBe("?slack=installed");
    expect(rows.map((r) => [r.orgId, r.teamId])).toEqual([
      [A.org, A.team],
      [B.org, B.team],
    ]);
  });

  it("callback: no or another binding cookie, an error, no code or an unknown flow: no call to Slack", async () => {
    const { state, cookie } = await begun(A);
    expect(await callback({ code: "c", state }, null)).toBe("?error=oauth_failed");
    const other = await begun(B);
    expect(await callback({ code: "c", state }, other.cookie)).toBe("?error=oauth_failed");
    expect(await callback({ error: "access_denied", state }, cookie)).toBe("?error=oauth_failed");
    expect(await callback({ code: "c", error: "access_denied", state }, cookie)).toBe(
      "?error=oauth_failed",
    );
    expect(await callback({ state }, cookie)).toBe("?error=oauth_failed");
    expect(await callback({ code: "c".repeat(2049), state }, cookie)).toBe("?error=oauth_failed");
    // The binding cookie and the query are checked before the flow is read.
    expect(finds).toBe(0);
    flows.clear();
    expect(await callback({ code: "c", state }, cookie)).toBe("?error=oauth_failed");
    expect(finds).toBe(1);
    expect(fetched).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("callback: Slack down or a refused grant stores nothing and is never retried", async () => {
    slackStatus = 503;
    expect(await install(A)).toBe("?error=provider_unavailable");
    slackStatus = 200;
    grant = { ...grantFor(A.team), authed_user: { id: "U1", scope: "identify" } };
    expect(await install(A)).toBe("?error=oauth_failed");
    grant = { ...grantFor(A.team), is_enterprise_install: true };
    expect(await install(A)).toBe("?error=oauth_failed");
    expect(fetched).toHaveLength(3);
    expect(rows).toEqual([]);
    expect(sealedFor).toEqual([]);
  });

  it("callback: the store's outcomes, and a flow works once", async () => {
    // B holds the workspace A tries to install: named by no org.
    grant = grantFor(B.team);
    expect(await install(B)).toBe("?slack=installed");
    const a = await begun(A);
    expect(await callback({ code: "c", state: a.state }, a.cookie)).toBe("?error=slack_team_taken");
    expect(await callback({ code: "c", state: a.state }, a.cookie)).toBe("?error=oauth_failed");
    // A installed meanwhile from another flow; the session of a flow that ended.
    grant = grantFor(A.team);
    const first = await begun(A);
    const second = await begun(A);
    expect(await callback({ code: "c", state: first.state }, first.cookie)).toBe(
      "?slack=installed",
    );
    expect(await callback({ code: "c", state: second.state }, second.cookie)).toBe(
      "?error=slack_already_installed",
    );
    const bAgain = rows.find((r) => r.orgId === B.org);
    if (bAgain !== undefined) bAgain.revoked = true;
    const late = await begun(B);
    ended.add(B.session);
    expect(await callback({ code: "c", state: late.state }, late.cookie)).toBe(
      "?error=account_locked",
    );
  });

  it("callback: a database error is oauth_failed, logged without the error or the token", async () => {
    completeThrows = true;
    expect(await install(A)).toBe("?error=oauth_failed");
    expect(logged).toEqual([["slack install callback: database error"]]);
    expect(JSON.stringify(logged)).not.toContain(TOKEN);
  });

  it("callback: a seal failure is oauth_failed, logged as its own fixed line, and nothing is stored", async () => {
    sealThrows = true;
    expect(await install(A)).toBe("?error=oauth_failed");
    expect(logged).toEqual([["slack install callback: seal error"]]);
    expect(JSON.stringify(logged)).not.toContain(TOKEN);
    expect(stored).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("read and revoke: the session's org only; a second revoke answers the same", async () => {
    expect((await session(null, "GET", "/v1/chat/slack/installation")).status).toBe(401);
    expect((await session(null, "DELETE", "/v1/chat/slack/installation")).status).toBe(401);
    expect(await install(A)).toBe("?slack=installed");
    grant = grantFor(B.team);
    expect(await install(B)).toBe("?slack=installed");
    const aId = rows[0]?.id ?? "";
    for (let i = 0; i < 2; i++) {
      const r = await session(A, "DELETE", "/v1/chat/slack/installation");
      expect(r.status).toBe(200);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(await r.json()).toEqual({ installation: null });
    }
    expect(revokes).toEqual([{ orgId: A.org, userId: A.user, installationId: aId }]);
    expect((await read(A)).installation).toBeNull();
    expect((await read(B)).installation?.team_id).toBe(B.team);
  });
});
