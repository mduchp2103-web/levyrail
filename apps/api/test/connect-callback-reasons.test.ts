// ADR-011 §2.5 (amendment 23/12/2026): every failed connect callback logs one closed reason, with the
// provider's name and no value of the provider, the browser or the flow. Two orgs, so the flow of one is
// never completed for the other. Fake flow store, fake providers behind the injected `fetch` and `get`.
import { createHmac, randomBytes } from "node:crypto";
import type { KeyCheckAnswer } from "@levyrail/connectors-verified";
import type { ConnectorKey } from "@levyrail/db";
import { type FetchLike, newState, sha256Hex } from "@levyrail/oauth-core";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/auth.js";
import {
  type ConnectFlowStore,
  type ConnectOAuthDeps,
  registerConnectOAuthRoutes,
} from "../src/routes/connect-oauth.js";

const KEY: ConnectorKey = { id: "k1", key: randomBytes(32) };
const CLIENTS = {
  notion: { clientId: "notion-client", clientSecret: "notion-secret-0123456789" },
  shopify: { clientId: "shopify-client", clientSecret: "shopify-secret-0123456789" },
};
const TOKEN = "ntn_GRANTEDtoken0123456789";
const STATE = newState().state;
const ORGS = ["org-a", "org-b"] as const;

let grant: Record<string, unknown>;
let tokenStatus: number;
let scopes: KeyCheckAnswer;
let complete: "connected" | "flow_invalid" | "connector_exists" | "not_allowed";
let flowOrg: string | null;
let completedFor: string[];
let logged: unknown[][];

const flows: ConnectFlowStore = {
  hasLiveAccount: () => Promise.resolve(false),
  begin: () => Promise.resolve("begun"),
  find: (_hash, provider) =>
    Promise.resolve(
      flowOrg === null
        ? null
        : { orgId: flowOrg, host: provider === "shopify" ? "acme.myshopify.com" : null },
    ),
  complete: (input) => {
    completedFor.push(input.orgId);
    return Promise.resolve(complete);
  },
};
const fetch: FetchLike = () =>
  Promise.resolve({ status: tokenStatus, text: () => Promise.resolve(JSON.stringify(grant)) });

const make = (over: Partial<ConnectOAuthDeps> = {}) => {
  const app = new Hono<Env>();
  registerConnectOAuthRoutes(app, {
    providers: CLIENTS,
    flows,
    fetch,
    appOrigin: "https://app.levyrail.test",
    signedIn: () => Promise.resolve(new Response(null, { status: 401 })),
    key: KEY,
    get: () => Promise.resolve(scopes),
    logger: { error: (...a: unknown[]) => void logged.push(a) },
    ...over,
  });
  return app;
};

const callback = async (
  app: Hono<Env>,
  q: Record<string, string> = { code: "the-code", state: STATE },
  cookie = `__Host-levyrail_oauth=${STATE}`,
) => {
  const r = await app.request(
    `/v1/connectors/oauth/notion/callback?${new URLSearchParams(q).toString()}`,
    { headers: { Cookie: cookie } },
  );
  return r.headers.get("Location")?.replace("https://app.levyrail.test", "") ?? "";
};

beforeEach(() => {
  grant = { access_token: TOKEN };
  tokenStatus = 200;
  scopes = { status: 200, body: { type: "bot" } };
  complete = "connected";
  flowOrg = ORGS[0];
  completedFor = [];
  logged = [];
});

describe("connect callback: one closed reason per failure", () => {
  it.each([
    ["a wrong binding cookie", { cookie: "__Host-levyrail_oauth=other" }, "state_mismatch"],
    ["a provider error", { q: { error: "server_error", state: STATE } }, "provider_error"],
    ["no code", { q: { state: STATE } }, "no_code"],
    ["an unknown flow", { flow: null }, "flow_not_found"],
    ["a refused code", { status: 400 }, "exchange_refused"],
    ["a provider that is down", { status: 503 }, "exchange_unavailable"],
    [
      "an answer with an expiry",
      { grant: { access_token: TOKEN, expires_in: 5 } },
      "expiring_grant",
    ],
    ["a missing sealing key", { key: null }, "key_unavailable"],
    ["a refused token", { scopes: { status: 401, body: null } }, "credential_refused"],
    ["an unreachable key check", { scopes: "unavailable" }, "key_check_unavailable"],
    ["an account that exists", { complete: "connector_exists" }, "connector_exists"],
    ["a flow that was used", { complete: "flow_invalid" }, "flow_invalid"],
    ["a session that was revoked", { complete: "not_allowed" }, "not_allowed"],
  ] as const)("%s logs %s", async (_name, set, reason) => {
    const o = set as Record<string, unknown>;
    if ("status" in o) tokenStatus = o.status as number;
    if ("grant" in o) grant = o.grant as Record<string, unknown>;
    if ("scopes" in o) scopes = o.scopes as KeyCheckAnswer;
    if ("complete" in o) complete = o.complete as typeof complete;
    if ("flow" in o) flowOrg = o.flow as string | null;
    const app = make("key" in o ? { key: null } : {});
    const to = await callback(
      app,
      o.q as Record<string, string> | undefined,
      o.cookie as string | undefined,
    );
    expect(to).toMatch(/^\/connections\?error=[a-z_]+$/);
    expect(logged).toEqual([[`connect callback failed: provider=notion reason=${reason}`]]);
    const line = String(logged[0]?.[0]);
    for (const secret of [TOKEN, STATE, "the-code", sha256Hex(STATE)])
      expect(line).not.toContain(secret);
  });

  it("Shopify: a grant that can write logs scope_refused, and a wrong HMAC bad_hmac", async () => {
    const signed = (secret: string) => {
      const params = new URLSearchParams({
        code: "the-code",
        state: STATE,
        shop: "acme.myshopify.com",
      });
      const msg = [...params.keys()]
        .sort()
        .map((k) => `${k}=${params.get(k) ?? ""}`)
        .join("&");
      params.set("hmac", createHmac("sha256", secret).update(msg).digest("hex"));
      return params.toString();
    };
    const go = async (qs: string) => {
      const r = await make().request(`/v1/connectors/oauth/shopify/callback?${qs}`, {
        headers: { Cookie: `__Host-levyrail_oauth=${STATE}` },
      });
      return r.headers.get("Location");
    };
    expect(await go(signed("not-the-secret"))).toContain("error=oauth_failed");
    scopes = { status: 200, body: { access_scopes: [{ handle: "write_orders" }] } };
    expect(await go(signed(CLIENTS.shopify.clientSecret))).toContain("error=scope_refused");
    expect(logged).toEqual([
      ["connect callback failed: provider=shopify reason=bad_hmac"],
      ["connect callback failed: provider=shopify reason=scope_refused"],
    ]);
  });

  it("a flow of org B is never completed for org A, and a success logs nothing", async () => {
    flowOrg = ORGS[1];
    expect(await callback(make())).toBe("/connections?connected=notion");
    expect(completedFor).toEqual([ORGS[1]]);
    expect(logged).toEqual([]);
  });
});
