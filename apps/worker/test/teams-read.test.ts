// The Teams read of the connector port (ADR-030 §2.1–§2.2, spec §4–§5): what is sent, to whom, and
// that nothing else can be. The HTTP layer is a recording stub, so a test proves every request.
import { createHash } from "node:crypto";
import type { TeamsReadRequest } from "@levyrail/connectors-verified";
import type { BoundedRead } from "@levyrail/bounded-http";
import { describe, expect, it } from "vitest";
import {
  TEAMS_GRAPH_HOST,
  TEAMS_LOGIN_HOST,
  type TeamsReadContext,
  TeamsReadConfigError,
  teamsMessage,
  teamsReader,
  teamsReaderFromEnv,
} from "../src/verify/teams-read.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const TEAM_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TEAM_A2 = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2";
const TEAM_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CHANNEL = "19:abc_DEF-1@thread.tacv2";
const SECRET = "client-secret-value";
const TEXT = "Hello <b>team</b>";
const HASH = createHash("sha256").update(TEXT, "utf8").digest("hex");
const SENDER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

interface Call {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly maxRedirects: number | undefined;
  readonly hosts: string[];
  readonly headers: Record<string, string> | undefined;
  readonly form: string | null;
}

const response = (status: number, json?: unknown): BoundedRead => {
  const base = {
    url: null,
    redirects: [],
    addressClass: "public" as const,
    classified: true,
  };
  if (status >= 200 && status < 300 && json !== undefined)
    return {
      ...base,
      kind: "response",
      finalUrl: "x",
      status,
      body: Buffer.from(JSON.stringify(json)),
    };
  if (status >= 200 && status < 300)
    return { ...base, kind: "response", finalUrl: "x", status, body: Buffer.alloc(0) };
  return { ...base, kind: "error", error: "http_error", finalUrl: "x", status };
};

const message = (over: Record<string, unknown> = {}) => ({
  id: "1614618259349",
  messageType: "message",
  replyToId: null,
  createdDateTime: "2026-12-17T10:00:05.000Z",
  lastEditedDateTime: null,
  deletedDateTime: null,
  from: { user: { id: SENDER.toUpperCase() } },
  body: { contentType: "html", content: TEXT },
  channelIdentity: { teamId: TEAM_A.toUpperCase(), channelId: CHANNEL },
  ...over,
});

function setup(
  answers: {
    token?: () => BoundedRead;
    graph?: () => BoundedRead;
  } = {},
  extra: Partial<Parameters<typeof teamsReader>[0]> = {},
) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let clock = 1_000_000;
  let tokens = 0;
  const record = (
    method: "GET" | "POST",
    url: string,
    o: {
      maxRedirects?: number;
      allowedHosts: ReadonlySet<string>;
      headers?: Readonly<Record<string, string>>;
    },
    form: URLSearchParams | null,
  ): Call => {
    const c: Call = {
      method,
      url,
      maxRedirects: o.maxRedirects,
      hosts: [...o.allowedHosts],
      headers: o.headers === undefined ? undefined : { ...o.headers },
      form: form === null ? null : form.toString(),
    };
    calls.push(c);
    return c;
  };
  const reader = teamsReader({
    clientId: "app-id",
    clientSecret: SECRET,
    read: { devPrivateHosts: new Set() },
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    http: {
      postForm: (url, o, form) => {
        record("POST", url, o, form);
        tokens += 1;
        return Promise.resolve(
          answers.token?.() ??
            response(200, { access_token: `tok-${String(tokens)}`, expires_in: 3600 }),
        );
      },
      get: (url, o) => {
        record("GET", url, o, null);
        return Promise.resolve(answers.graph?.() ?? response(200, message()));
      },
    },
    ...extra,
  });
  return {
    reader,
    calls,
    sleeps,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const req = (over: Partial<TeamsReadRequest["params"]> = {}): TeamsReadRequest => ({
  provider: "teams",
  operation: "channel_message",
  action_id: "act-1",
  params: {
    provider: "teams",
    team_id: TEAM_A,
    channel_id: CHANNEL,
    body_type: "html",
    text_sha256: HASH,
    sender_id: SENDER,
    ...over,
  },
});

const ctx = (over: Partial<TeamsReadContext> = {}): TeamsReadContext => ({
  orgId: "org-1",
  account: { tenantId: TENANT_A, teamIds: [TEAM_A, TEAM_A2] },
  tokenIssuedAt: "2026-12-17T10:00:00.000Z",
  reported: "1614618259349",
  ...over,
});

describe("teams read: the two requests and no others", () => {
  it("makes one token request and one GET, to the fixed hosts, with the tenant's own path", async () => {
    const t = setup();
    const r = await t.reader.read(req(), ctx());
    expect(t.calls).toHaveLength(2);
    const [post, get] = t.calls;
    expect(post?.method).toBe("POST");
    expect(post?.url).toBe(`https://${TEAMS_LOGIN_HOST}/${TENANT_A}/oauth2/v2.0/token`);
    expect(post?.hosts).toEqual([TEAMS_LOGIN_HOST]);
    expect(post?.form).toContain("grant_type=client_credentials");
    expect(post?.form).toContain("scope=https%3A%2F%2Fgraph.microsoft.com%2F.default");
    expect(get?.method).toBe("GET");
    expect(get?.url).toBe(
      `https://${TEAMS_GRAPH_HOST}/v1.0/teams/${TEAM_A}/channels/${CHANNEL}/messages/1614618259349`,
    );
    expect(get?.hosts).toEqual([TEAMS_GRAPH_HOST]);
    // The credential goes to one URL only: no redirect is followed.
    expect(get?.maxRedirects).toBe(0);
    expect(get?.headers).toEqual({ authorization: "Bearer tok-1" });
    expect(r.result).toBe("ok");
  });

  it("returns ids, times, a type and a hash, never the text, the token or the secret", async () => {
    const t = setup();
    const r = await t.reader.read(req(), ctx());
    if (r.result !== "ok") throw new Error("expected ok");
    expect(r.objects).toEqual([
      {
        id: "1614618259349",
        team_id: TEAM_A,
        channel_id: CHANNEL,
        message_type: "message",
        reply_to_id: null,
        created_at: "2026-12-17T10:00:05.000Z",
        last_edited_at: null,
        deleted_at: null,
        from_id: SENDER,
        body_type: "html",
        content_sha256: HASH,
      },
    ]);
    const all = JSON.stringify(r);
    for (const s of [TEXT, SECRET, "tok-1"]) expect(all).not.toContain(s);
    expect(r.context).toEqual({
      token_issued_at: "2026-12-17T10:00:00.000Z",
      reported_object_id: "1614618259349",
    });
  });

  it("refuses a team, channel or message id that is not the one form, with no request", async () => {
    const t = setup();
    for (const bad of [
      req({ team_id: `${TEAM_A}/../x` }),
      req({ team_id: "not-a-guid" }),
      req({ channel_id: "19:x@thread.tacv2/../../me" }),
      req({ channel_id: "general" }),
    ]) {
      const r = await t.reader.read(bad, ctx());
      expect(r).toEqual({ result: "unavailable", code: "read_failed" });
    }
    const r = await t.reader.read(req(), ctx({ reported: "1/../../me" }));
    // A reported id that is not a message id reads nothing: the judge ends `item_not_found`.
    expect(r.result === "ok" && r.objects).toEqual([]);
    expect(t.calls).toHaveLength(0);
  });

  it("makes no request without a reported id", async () => {
    const t = setup();
    const r = await t.reader.read(req(), ctx({ reported: null }));
    expect(r.result === "ok" && r.objects).toEqual([]);
    expect(t.calls).toHaveLength(0);
  });
});

describe("teams read: whose team it is (check 1, hard rule 2)", () => {
  it("a team that is not on the account's list ends account_mismatch before any request", async () => {
    const t = setup();
    const r = await t.reader.read(req({ team_id: TEAM_B }), ctx());
    expect(r).toEqual({ result: "unavailable", code: "account_mismatch" });
    expect(t.calls).toHaveLength(0);
  });

  it("no live account ends no_credential with no request", async () => {
    const t = setup();
    expect(await t.reader.read(req(), ctx({ account: null }))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(t.calls).toHaveLength(0);
  });

  it("no verifier app configured ends no_credential with no request", async () => {
    const t = setup({}, { clientId: null, clientSecret: null });
    expect(await t.reader.read(req(), ctx())).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(t.calls).toHaveLength(0);
  });

  it("two tenants, two teams: each token request names its own tenant and is never shared", async () => {
    const t = setup();
    await t.reader.read(req(), ctx());
    await t.reader.read(
      req({ team_id: TEAM_B }),
      ctx({ orgId: "org-2", account: { tenantId: TENANT_B, teamIds: [TEAM_B] } }),
    );
    const posts = t.calls.filter((c) => c.method === "POST").map((c) => c.url);
    expect(posts).toEqual([
      `https://${TEAMS_LOGIN_HOST}/${TENANT_A}/oauth2/v2.0/token`,
      `https://${TEAMS_LOGIN_HOST}/${TENANT_B}/oauth2/v2.0/token`,
    ]);
    const gets = t.calls.filter((c) => c.method === "GET");
    expect(gets.map((c) => c.headers?.authorization)).toEqual(["Bearer tok-1", "Bearer tok-2"]);
  });

  it("a tenant id that is not a GUID is never put into the token URL", async () => {
    const t = setup();
    const r = await t.reader.read(
      req(),
      ctx({ account: { tenantId: `${TENANT_A}/../x`, teamIds: [TEAM_A] } }),
    );
    expect(r).toEqual({ result: "unavailable", code: "account_mismatch" });
    expect(t.calls).toHaveLength(0);
  });
});

describe("teams read: what Graph answers", () => {
  const code = async (graph: () => BoundedRead) => {
    const t = setup({ graph });
    return t.reader.read(req(), ctx());
  };
  it("404 is never a failure: no object, the judge ends item_not_found", async () => {
    const r = await code(() => response(404));
    expect(r.result === "ok" && r.objects).toEqual([]);
  });
  it("403 is scope_missing, 401 is no_credential, 5xx is provider_unavailable", async () => {
    expect(await code(() => response(403))).toEqual({
      result: "unavailable",
      code: "scope_missing",
    });
    expect(await code(() => response(401))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(await code(() => response(503))).toEqual({
      result: "unavailable",
      code: "provider_unavailable",
    });
  });
  it("a body that is not a message is read_failed", async () => {
    const bad = (): BoundedRead => ({
      ...response(200, {}),
      kind: "response",
      finalUrl: "x",
      status: 200,
      body: Buffer.from("<html>"),
    });
    expect(await code(bad)).toEqual({ result: "unavailable", code: "read_failed" });
    expect(await code(() => response(200, { id: "1" }))).toEqual({
      result: "unavailable",
      code: "read_failed",
    });
  });
  it("a timeout or a transport failure is provider_unavailable", async () => {
    const fail = (error: "timeout" | "transport"): BoundedRead => ({
      url: null,
      redirects: [],
      addressClass: "public",
      classified: true,
      kind: "error",
      error,
    });
    expect(await code(() => fail("timeout"))).toEqual({
      result: "unavailable",
      code: "provider_unavailable",
    });
    expect(await code(() => fail("transport"))).toEqual({
      result: "unavailable",
      code: "provider_unavailable",
    });
  });
  it("a redirect is never followed: the one URL is all that is asked", async () => {
    const t = setup({
      graph: () => ({
        url: null,
        redirects: [],
        addressClass: "public",
        classified: true,
        kind: "error",
        error: "redirect_limit",
      }),
    });
    expect(await t.reader.read(req(), ctx())).toEqual({
      result: "unavailable",
      code: "read_failed",
    });
    expect(t.calls.filter((c) => c.method === "GET")).toHaveLength(1);
  });
});

describe("teams read: the token", () => {
  it("is kept in memory until it nears its end, then asked again", async () => {
    const t = setup();
    await t.reader.read(req(), ctx());
    await t.reader.read(req(), ctx());
    expect(t.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    t.advance(3600 * 1000);
    await t.reader.read(req(), ctx());
    expect(t.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });
  it("is dropped after a 401, so the next read asks for a new one", async () => {
    let n = 0;
    const t = setup({ graph: () => (n++ === 0 ? response(401) : response(200, message())) });
    await t.reader.read(req(), ctx());
    await t.reader.read(req(), ctx());
    expect(t.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });
  it("a token request the tenant refuses ends no_credential and the secret is in no result", async () => {
    const t = setup({ token: () => response(400) });
    const r = await t.reader.read(req(), ctx());
    expect(r).toEqual({ result: "unavailable", code: "no_credential" });
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(t.calls.filter((c) => c.method === "GET")).toHaveLength(0);
  });
  it("a token answer without a usable token or lifetime is read_failed", async () => {
    for (const body of [
      {},
      { access_token: "has space", expires_in: 3600 },
      { access_token: "t", expires_in: 30 },
    ]) {
      const t = setup({ token: () => response(200, body) });
      expect(await t.reader.read(req(), ctx())).toEqual({
        result: "unavailable",
        code: "read_failed",
      });
    }
  });
});

describe("teams read: limits", () => {
  it("a 429 is retried read-only with backoff, then provider_unavailable; no more than 3 GETs", async () => {
    const t = setup({ graph: () => response(429) });
    const r = await t.reader.read(req(), ctx());
    expect(r).toEqual({ result: "unavailable", code: "provider_unavailable" });
    expect(t.calls.filter((c) => c.method === "GET")).toHaveLength(3);
    expect(t.sleeps).toEqual([500, 1000]);
  });
  it("a 429 followed by an answer reads it", async () => {
    let n = 0;
    const t = setup({ graph: () => (n++ === 0 ? response(429) : response(200, message())) });
    const r = await t.reader.read(req(), ctx());
    expect(r.result === "ok" && r.objects).toHaveLength(1);
  });
  it("a per-org budget stops one org without touching another", async () => {
    const t = setup({}, { perOrgPerMinute: 2 });
    await t.reader.read(req(), ctx());
    await t.reader.read(req(), ctx());
    const before = t.calls.length;
    expect(await t.reader.read(req(), ctx())).toEqual({
      result: "unavailable",
      code: "provider_unavailable",
    });
    expect(t.calls).toHaveLength(before);
    const other = await t.reader.read(req(), ctx({ orgId: "org-2" }));
    expect(other.result).toBe("ok");
    t.advance(61_000);
    expect((await t.reader.read(req(), ctx())).result).toBe("ok");
  });
  it("after repeated 403 the team is not read for a while, and another team of the account is", async () => {
    const t = setup({ graph: () => response(403) });
    for (let i = 0; i < 3; i++) await t.reader.read(req(), ctx());
    const before = t.calls.length;
    expect(await t.reader.read(req(), ctx())).toEqual({
      result: "unavailable",
      code: "scope_missing",
    });
    expect(t.calls).toHaveLength(before);
    await t.reader.read(req({ team_id: TEAM_A2 }), ctx());
    expect(t.calls.length).toBeGreaterThan(before);
    t.advance(5 * 60_000 + 1);
    await t.reader.read(req(), ctx());
    expect(t.calls.length).toBeGreaterThan(before + 1);
  });
});

describe("teams read: the allowlist (template §2 item 1)", () => {
  it("over every scenario, only the token POST and the message GET are ever made", async () => {
    const t = setup();
    await t.reader.read(req(), ctx());
    await t.reader.read(req({ team_id: TEAM_A2 }), ctx());
    await t.reader.read(req({ team_id: TEAM_B }), ctx());
    const login = new RegExp(
      `^https://${TEAMS_LOGIN_HOST.replaceAll(".", "\\.")}/[0-9a-f-]{36}/oauth2/v2\\.0/token$`,
    );
    const graph = new RegExp(
      `^https://${TEAMS_GRAPH_HOST.replaceAll(".", "\\.")}/v1\\.0/teams/[0-9a-f-]{36}/channels/19:[A-Za-z0-9_-]+@thread\\.(tacv2|skype)/messages/[0-9]+$`,
    );
    expect(t.calls.length).toBeGreaterThan(0);
    for (const c of t.calls) {
      if (c.method === "POST") expect(login.test(c.url)).toBe(true);
      else {
        expect(graph.test(c.url)).toBe(true);
        expect(c.maxRedirects).toBe(0);
      }
      expect(c.url).not.toMatch(/[?#]/);
      expect(c.hosts).toHaveLength(1);
    }
  });
});

describe("teamsMessage", () => {
  const body = (o: unknown) => Buffer.from(JSON.stringify(o));
  it("takes the sender from an application when no user is present, lower-cased", () => {
    const m = teamsMessage(body(message({ from: { application: { id: SENDER.toUpperCase() } } })));
    expect(m.from_id).toBe(SENDER);
  });
  it("a message with neither user nor application has no sender", () => {
    expect(teamsMessage(body(message({ from: null }))).from_id).toBeNull();
  });
  it("hashes body.content as Graph returned it, with no normalisation", () => {
    const c = "  \u00e9\n<p>x</p> ";
    const m = teamsMessage(body(message({ body: { contentType: "text", content: c } })));
    expect(m.content_sha256).toBe(createHash("sha256").update(c, "utf8").digest("hex"));
    expect(m.body_type).toBe("text");
  });
  it("carries the edit and deletion times and the reply id", () => {
    const m = teamsMessage(
      body(
        message({
          lastEditedDateTime: "2026-12-17T10:01:00Z",
          deletedDateTime: "2026-12-17T10:02:00Z",
          replyToId: "1",
        }),
      ),
    );
    expect([m.last_edited_at, m.deleted_at, m.reply_to_id]).toEqual([
      "2026-12-17T10:01:00Z",
      "2026-12-17T10:02:00Z",
      "1",
    ]);
  });
});

describe("teams read: C4's nits on #1608", () => {
  it("the cool-off answers with the code of the refusals: no_credential after 401s, scope_missing after 403s", async () => {
    const t = setup({ graph: () => response(401) });
    for (let i = 0; i < 3; i++) await t.reader.read(req(), ctx());
    const before = t.calls.length;
    expect(await t.reader.read(req(), ctx())).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(t.calls).toHaveLength(before);
  });
  it("a 404 does not end a run of refusals; only a good message read does", async () => {
    const seq = [403, 403, 404, 403];
    let i = 0;
    const t = setup({ graph: () => response(seq[i++] ?? 403) });
    for (let n = 0; n < 4; n++) await t.reader.read(req(), ctx());
    const before = t.calls.length;
    expect(await t.reader.read(req(), ctx())).toEqual({
      result: "unavailable",
      code: "scope_missing",
    });
    expect(t.calls).toHaveLength(before);
  });
});

describe("teamsReaderFromEnv", () => {
  const read = { devPrivateHosts: new Set<string>() };
  const good = {
    LEVYRAIL_TEAMS_CLIENT_ID: TEAM_B,
    LEVYRAIL_TEAMS_CLIENT_SECRET: "s".repeat(20),
  };
  it("is off with neither variable, or both blank; a reader with both", () => {
    expect(teamsReaderFromEnv({}, read)).toBeNull();
    expect(
      teamsReaderFromEnv({ LEVYRAIL_TEAMS_CLIENT_ID: "", LEVYRAIL_TEAMS_CLIENT_SECRET: " " }, read),
    ).toBeNull();
    expect(teamsReaderFromEnv(good, read)).not.toBeNull();
  });
  it("stops the start-up on one without the other, a client id that is not a GUID or a bad secret, and says no value", () => {
    const bad = [
      { LEVYRAIL_TEAMS_CLIENT_ID: TEAM_B },
      { LEVYRAIL_TEAMS_CLIENT_SECRET: good.LEVYRAIL_TEAMS_CLIENT_SECRET },
      { ...good, LEVYRAIL_TEAMS_CLIENT_ID: "not-a-guid" },
      { ...good, LEVYRAIL_TEAMS_CLIENT_SECRET: `${"s".repeat(20)} x` },
      { ...good, LEVYRAIL_TEAMS_CLIENT_SECRET: "short" },
    ];
    for (const env of bad) {
      let message = "";
      try {
        teamsReaderFromEnv(env, read);
      } catch (e) {
        expect(e).toBeInstanceOf(TeamsReadConfigError);
        message = (e as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("s".repeat(8));
    }
  });
});
