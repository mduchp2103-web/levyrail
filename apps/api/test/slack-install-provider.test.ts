// The Slack install app (api-spec §4.15; F2 §6): its variables, its consent page and the one
// `oauth.v2.access` exchange, against a fake behind the injected fetch. No network.
import { type FetchLike, OAuthError } from "@levyrail/oauth-core";
import { describe, expect, it } from "vitest";
import { ConnectConfigError } from "../src/routes/connect-providers.js";
import {
  SLACK_BOT_SCOPES,
  exchangeSlackCode,
  slackAuthorizeUrl,
  slackClientFromEnv,
} from "../src/routes/slack-install-provider.js";

const ID = "1234567890.0987654321";
const SECRET = "slack-secret-never-shown-42";
const CLIENT = { clientId: ID, clientSecret: SECRET };
const REDIRECT = "https://app.levyrail.test/v1/chat/slack/install/callback";
const TOKEN = "xoxb-111-222-tokenNeverShown";

describe("slackClientFromEnv", () => {
  const env = (id?: string, secret?: string) => ({
    LEVYRAIL_SLACK_CLIENT_ID: id,
    LEVYRAIL_SLACK_CLIENT_SECRET: secret,
  });
  const refusal = (e: Record<string, string | undefined>): string => {
    try {
      slackClientFromEnv(e);
    } catch (err) {
      expect(err).toBeInstanceOf(ConnectConfigError);
      return (err as Error).message;
    }
    throw new Error("expected a ConnectConfigError");
  };

  it("is off with neither variable, or both empty or blank", () => {
    expect(slackClientFromEnv({})).toBeNull();
    for (const [id, secret] of [
      ["", ""],
      [" ", "\t"],
    ])
      expect(slackClientFromEnv(env(id, secret))).toBeNull();
  });

  it("is on with both set, at the bounds of 8 and 512 printable characters", () => {
    expect(slackClientFromEnv(env(ID, SECRET))).toEqual(CLIENT);
    expect(slackClientFromEnv(env("a".repeat(8), "b".repeat(512)))).toEqual({
      clientId: "a".repeat(8),
      clientSecret: "b".repeat(512),
    });
  });

  it("stops the start-up on half a pair, a bad value or the id as secret, naming no value", () => {
    expect(refusal(env(ID, undefined))).toBe(
      "LEVYRAIL_SLACK_CLIENT_SECRET is required with LEVYRAIL_SLACK_CLIENT_ID",
    );
    expect(refusal(env(undefined, SECRET))).toBe(
      "LEVYRAIL_SLACK_CLIENT_ID is required with LEVYRAIL_SLACK_CLIENT_SECRET",
    );
    for (const [id, secret] of [
      [ID, ""],
      ["", SECRET],
      ["short", SECRET],
      [ID, "x".repeat(513)],
      [ID, "has space-in-it"],
      [ID, "badésecret"],
    ]) {
      const message = refusal(env(id, secret));
      expect(message).toMatch(/^LEVYRAIL_SLACK_CLIENT_(ID|SECRET) must be 8 to 512/);
      expect(message).not.toContain(SECRET);
    }
    expect(refusal(env(ID, ID))).toBe(
      "LEVYRAIL_SLACK_CLIENT_SECRET must not equal LEVYRAIL_SLACK_CLIENT_ID",
    );
  });
});

describe("slackAuthorizeUrl", () => {
  it("is Slack's v2 consent page with the three bot scopes and no user scope", () => {
    const u = new URL(
      slackAuthorizeUrl({ clientId: ID, redirectUri: REDIRECT, state: "state-abc_123" }),
    );
    expect(u.origin + u.pathname).toBe("https://slack.com/oauth/v2/authorize");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: ID,
      scope: "chat:write,im:write,im:history",
      redirect_uri: REDIRECT,
      state: "state-abc_123",
    });
    expect(SLACK_BOT_SCOPES).toEqual(["chat:write", "im:write", "im:history"]);
  });
});

describe("exchangeSlackCode", () => {
  const good = {
    ok: true,
    app_id: "A0123",
    authed_user: { id: "U0123" },
    scope: "chat:write,im:write,im:history",
    token_type: "bot",
    access_token: TOKEN,
    bot_user_id: "U0BOT",
    team: { id: "T0ABC123", name: "Acme" },
    enterprise: null,
    is_enterprise_install: false,
  };
  const fake = (status: number, body: unknown) => {
    const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
    const fetch: FetchLike = (url, init) => {
      calls.push({ url, init });
      const text = typeof body === "string" ? body : JSON.stringify(body);
      return Promise.resolve({ status, text: () => Promise.resolve(text) });
    };
    return { calls, fetch };
  };
  const exchange = (fetch: FetchLike) =>
    exchangeSlackCode({ client: CLIENT, code: "code-1", redirectUri: REDIRECT }, fetch);
  const failure = async (body: unknown, status = 200): Promise<string> => {
    const { calls, fetch } = fake(status, body);
    const e: unknown = await exchange(fetch).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(OAuthError);
    expect((e as Error).message).not.toContain(TOKEN);
    expect((e as Error).message).not.toContain(SECRET);
    expect(calls).toHaveLength(1); // never retried (rule 5)
    return (e as OAuthError).code;
  };

  it("posts the code once to oauth.v2.access and keeps the team and the bot token", async () => {
    const { calls, fetch } = fake(200, good);
    await expect(exchange(fetch)).resolves.toEqual({ teamId: "T0ABC123", token: TOKEN });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe("https://slack.com/api/oauth.v2.access");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const basic = Buffer.from(`${ID}:${SECRET}`).toString("base64");
    expect(call?.init.headers.Authorization).toBe(`Basic ${basic}`);
    expect(Object.fromEntries(new URLSearchParams(call?.init.body))).toEqual({
      code: "code-1",
      redirect_uri: REDIRECT,
    });
  });

  it("accepts the three scopes in any order", async () => {
    const { fetch } = fake(200, { ...good, scope: "im:history,chat:write,im:write" });
    await expect(exchange(fetch)).resolves.toEqual({ teamId: "T0ABC123", token: TOKEN });
  });

  it("is provider_unavailable on a 5xx or a body that is not JSON, without retrying", async () => {
    expect(await failure({}, 503)).toBe("provider_unavailable");
    expect(await failure("<html>", 200)).toBe("provider_unavailable");
    const fetch: FetchLike = () => Promise.reject(new Error("timeout"));
    await expect(exchange(fetch)).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("is oauth_failed on Slack's ok:false or a 4xx", async () => {
    expect(await failure({ ok: false, error: "invalid_code" })).toBe("oauth_failed");
    expect(await failure({ ok: false }, 400)).toBe("oauth_failed");
    expect(await failure([good])).toBe("oauth_failed");
  });

  it("refuses anything but a bot token of one workspace with exactly the three scopes", async () => {
    const refused: unknown[] = [
      { ...good, ok: undefined },
      { ...good, token_type: "user" },
      { ...good, access_token: "xoxp-user-token" },
      { ...good, access_token: "xoxb-has space" },
      { ...good, access_token: undefined },
      { ...good, team: null },
      { ...good, team: { id: "E0ENTERPRISE" } },
      { ...good, team: { id: "t0abc123" } },
      { ...good, team: { id: `T${"A".repeat(21)}` } },
      { ...good, enterprise: { id: "E0123" } },
      { ...good, is_enterprise_install: true },
      { ...good, scope: "chat:write,im:write" },
      { ...good, scope: "chat:write,im:write,im:history,channels:read" },
      { ...good, scope: "chat:write,im:write,im:write" },
      { ...good, scope: undefined },
      { ...good, authed_user: { id: "U0123", scope: "identify" } },
      { ...good, authed_user: { id: "U0123", access_token: "xoxp-user" } },
      { ...good, refresh_token: "xoxe-1", expires_in: 43200 },
    ];
    for (const body of refused) expect(await failure(body)).toBe("oauth_failed");
  });
});
