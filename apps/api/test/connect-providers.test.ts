import { type FetchLike, OAuthError } from "@levyrail/oauth-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ConnectProvider,
  SHOPIFY_SCOPE,
  boundedConnectFetch,
  connectAuthorizeUrl,
  exchangeConnectCode,
  isConnectProvider,
} from "../src/routes/connect-providers.js";

// The connect providers against a fake behind the injected fetch (ADR-011 §2.5, §5): no network.
const CLIENT = { clientId: "client-id-123", clientSecret: "s3cret-never-shown-42" };
const REDIRECT = "https://app.levyrail.test/v1/connect/callback";
const STATE = "state-abc_DEF-123";
const SHOP = "acme-store.myshopify.com";

interface Call {
  url: string;
  init: Parameters<FetchLike>[1];
}
const fake = (status: number, body: string) => {
  const calls: Call[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve({ status, text: () => Promise.resolve(body) });
  };
  return { calls, fetch };
};
const json = (o: unknown) => JSON.stringify(o);
const hostOf = (p: ConnectProvider) => (p === "shopify" ? SHOP : null);
const exchange = (p: ConnectProvider, fetch: FetchLike, host = hostOf(p)) =>
  exchangeConnectCode(p, { client: CLIENT, code: "code-1", redirectUri: REDIRECT, host }, fetch);
const failure = async (p: Promise<unknown>): Promise<OAuthError> => {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(OAuthError);
  expect((e as Error).message).not.toContain(CLIENT.clientSecret);
  return e as OAuthError;
};

describe("connect providers", () => {
  it("knows notion and shopify only", () => {
    expect(isConnectProvider("notion")).toBe(true);
    expect(isConnectProvider("shopify")).toBe(true);
    expect(isConnectProvider("google")).toBe(false);
    expect(isConnectProvider(undefined)).toBe(false);
  });

  it("Notion's consent page: its host, the client, the redirect and the state", () => {
    const u = new URL(
      connectAuthorizeUrl("notion", {
        clientId: CLIENT.clientId,
        redirectUri: REDIRECT,
        state: STATE,
        host: null,
      }),
    );
    expect(u.origin + u.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: CLIENT.clientId,
      response_type: "code",
      owner: "user",
      redirect_uri: REDIRECT,
      state: STATE,
    });
  });

  it("Shopify's consent page is on the shop's host, with its one read-only scope", () => {
    const u = new URL(
      connectAuthorizeUrl("shopify", {
        clientId: CLIENT.clientId,
        redirectUri: REDIRECT,
        state: STATE,
        host: SHOP,
      }),
    );
    expect(u.origin + u.pathname).toBe(`https://${SHOP}/admin/oauth/authorize`);
    expect(SHOPIFY_SCOPE).toBe("read_orders");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: CLIENT.clientId,
      scope: "read_orders",
      redirect_uri: REDIRECT,
      state: STATE,
    });
  });

  it.each([null, "evil.example.com", "acme.myshopify.com.evil.test", "acme.myshopify.com/x", ""])(
    "no Shopify consent page for the shop host %j",
    (host) => {
      const input = { clientId: CLIENT.clientId, redirectUri: REDIRECT, state: STATE, host };
      expect(() => connectAuthorizeUrl("shopify", input)).toThrow();
    },
  );

  it("Notion: the code becomes the token; the secret goes only in Basic auth", async () => {
    const { calls, fetch } = fake(200, json({ access_token: "ntn_tok", workspace_id: "w-1" }));
    await expect(exchange("notion", fetch)).resolves.toBe("ntn_tok");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.notion.com/v1/oauth/token");
    expect(calls[0]?.init.method).toBe("POST");
    const basic = Buffer.from(`${CLIENT.clientId}:${CLIENT.clientSecret}`).toString("base64");
    expect(calls[0]?.init.headers.Authorization).toBe(`Basic ${basic}`);
    expect(JSON.parse(calls[0]?.init.body ?? "")).toEqual({
      grant_type: "authorization_code",
      code: "code-1",
      redirect_uri: REDIRECT,
    });
  });

  it("Shopify: the code becomes the token, asked of the shop's own host", async () => {
    const { calls, fetch } = fake(200, json({ access_token: "shpat_tok", scope: "read_orders" }));
    await expect(exchange("shopify", fetch)).resolves.toBe("shpat_tok");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://${SHOP}/admin/oauth/access_token`);
    expect(calls[0]?.init.headers.Authorization).toBeUndefined();
    expect(JSON.parse(calls[0]?.init.body ?? "")).toEqual({
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
      code: "code-1",
    });
  });

  it.each([null, "evil.example.com", "acme.myshopify.com@evil.test"])(
    "Shopify: no request at all for the shop host %j",
    async (host) => {
      const { calls, fetch } = fake(200, json({ access_token: "shpat_tok" }));
      expect((await failure(exchange("shopify", fetch, host))).code).toBe("oauth_failed");
      expect(calls).toHaveLength(0);
    },
  );

  describe.each(["notion", "shopify"] as const)("%s: a failed exchange", (p) => {
    it.each([
      [400, json({ error: "invalid_grant", detail: CLIENT.clientSecret }), "oauth_failed"],
      [401, "", "oauth_failed"],
      [503, "down", "provider_unavailable"],
      [200, "<html>not json</html>", "provider_unavailable"],
      [200, json(["access_token"]), "oauth_failed"],
      [200, json({ token_type: "bearer" }), "oauth_failed"],
      [200, json({ access_token: "" }), "oauth_failed"],
      [200, json({ access_token: "has space" }), "oauth_failed"],
      [200, json({ access_token: "t", refresh_token: "r" }), "oauth_failed"],
      [200, json({ access_token: "t", expires_in: 3600 }), "oauth_failed"],
    ])("HTTP %i %s is %s, without the secret", async (status, body, code) => {
      expect((await failure(exchange(p, fake(status, body).fetch))).code).toBe(code);
    });

    it("a network error is provider_unavailable, without the secret", async () => {
      const fetch: FetchLike = () => Promise.reject(new Error(`boom ${CLIENT.clientSecret}`));
      expect((await failure(exchange(p, fetch))).code).toBe("provider_unavailable");
    });
  });
});

describe("boundedConnectFetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("follows no redirect: a 302 stays a 302, and the exchange fails", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      seen.push(init);
      return Promise.resolve(new Response(null, { status: 302, headers: { Location: "/x" } }));
    });
    const res = await boundedConnectFetch("https://api.notion.com/v1/oauth/token", {
      method: "POST",
      headers: {},
    });
    expect(res.status).toBe(302);
    expect(seen[0]?.redirect).toBe("manual");
    expect((await failure(exchange("notion", boundedConnectFetch))).code).toBe("oauth_failed");
  });

  it("ends at a 10 s timeout, as provider_unavailable", async () => {
    const timer = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason as Error);
          });
          timer.abort(new DOMException("timed out", "TimeoutError"));
        }),
    );
    expect((await failure(exchange("notion", boundedConnectFetch))).code).toBe(
      "provider_unavailable",
    );
    expect(timeout).toHaveBeenCalledWith(10_000);
  });
});
