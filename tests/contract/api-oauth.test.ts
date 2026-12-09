// ADR-011 §2.6 (slice 4): the shapes of sign-in with a provider and of the read-only connect
// buttons. The routes are `planned` until C1's slices 3 and 6 run them. Every negative case changes
// one part of a valid example.
import { describe, expect, it } from "vitest";
import {
  AuthProvidersResponse,
  ConnectorOAuthStartRequest,
  ConnectorOAuthStartResponse,
  OAuthCallbackQuery,
  OAuthStartForm,
} from "../../packages/contracts/src/api/index.js";
import { loadDoc } from "./doc.js";

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;

describe("GET /v1/auth/providers", () => {
  it("lists provider names, each once; the list is open (apple joins after the debut)", () => {
    expect(ok(AuthProvidersResponse, { providers: [] })).toBe(true);
    expect(ok(AuthProvidersResponse, { providers: ["google", "github"] })).toBe(true);
    expect(ok(AuthProvidersResponse, { providers: ["apple"] })).toBe(true);
    expect(ok(AuthProvidersResponse, { providers: ["google", "google"] })).toBe(false);
    expect(ok(AuthProvidersResponse, { providers: ["Google"] })).toBe(false);
    expect(ok(AuthProvidersResponse, { providers: ["google"], client_id: "x" })).toBe(false);
  });
});

describe("POST /v1/auth/oauth/{provider}/start", () => {
  it("takes the human check's token and nothing else", () => {
    expect(ok(OAuthStartForm, { turnstile_token: "0.abc" })).toBe(true);
    expect(ok(OAuthStartForm, {})).toBe(false);
    expect(ok(OAuthStartForm, { turnstile_token: 1 })).toBe(false);
    // where to go after sign-in is never the caller's to choose (no open redirect)
    expect(ok(OAuthStartForm, { turnstile_token: "0.abc", redirect_uri: "https://x" })).toBe(false);
  });
});

describe("the callbacks", () => {
  it("read code, state and error, and leave the provider's other parameters alone", () => {
    expect(ok(OAuthCallbackQuery, { code: "c", state: "s" })).toBe(true);
    expect(ok(OAuthCallbackQuery, { error: "access_denied", state: "s" })).toBe(true);
    expect(ok(OAuthCallbackQuery, {})).toBe(true);
    // Google adds scope and authuser; Shopify adds hmac, shop, host and timestamp
    expect(ok(OAuthCallbackQuery, { code: "c", state: "s", scope: "openid", hmac: "h" })).toBe(
      true,
    );
    expect(ok(OAuthCallbackQuery, { code: "x".repeat(2049) })).toBe(false);
    expect(ok(OAuthCallbackQuery, { state: "x".repeat(513) })).toBe(false);
  });
});

describe("POST /v1/connectors/oauth/{provider}/start", () => {
  it("takes a Shopify shop of the one allowed form, or nothing", () => {
    expect(ok(ConnectorOAuthStartRequest, {})).toBe(true);
    expect(ok(ConnectorOAuthStartRequest, { shop: "acme-store.myshopify.com" })).toBe(true);
    expect(ok(ConnectorOAuthStartRequest, { shop: `${"a".repeat(60)}.myshopify.com` })).toBe(true);
    for (const shop of [
      "acme.example.com",
      "https://acme.myshopify.com",
      "acme.myshopify.com/admin",
      "-acme.myshopify.com",
      "ACME.myshopify.com",
      // 61 characters: the database (0072, `oauth_flows`) allows 60 (review of #904, F1)
      `${"a".repeat(61)}.myshopify.com`,
    ])
      expect(ok(ConnectorOAuthStartRequest, { shop }), shop).toBe(false);
    // the org is the session's (hard rule 2)
    expect(ok(ConnectorOAuthStartRequest, { org_id: "x" })).toBe(false);
  });

  it("answers the provider's https address to open", () => {
    expect(
      ok(ConnectorOAuthStartResponse, {
        authorize_url: "https://api.notion.com/v1/oauth/authorize?client_id=a&state=b",
      }),
    ).toBe(true);
    expect(ok(ConnectorOAuthStartResponse, { authorize_url: "http://api.notion.com/x" })).toBe(
      false,
    );
    expect(ok(ConnectorOAuthStartResponse, { authorize_url: "javascript:alert(1)" })).toBe(false);
  });
});

describe("the OpenAPI document", () => {
  const doc = loadDoc();
  const op = (path: string, method: string) =>
    doc.paths[path]?.[method] as
      | {
          "x-levyrail-status"?: string;
          "x-levyrail-kind"?: string;
          requestBody?: { content?: Record<string, unknown> };
          responses?: Record<string, { headers?: Record<string, unknown> }>;
        }
      | undefined;

  it("has the five routes for the dashboard, implemented since they run", () => {
    // `GET /v1/auth/providers` runs since ADR-011 slice 3, and the sign-in start and callback run
    // since their slices (planned → implemented, the one change the freeze allows: the route test of
    // apps/api wires them); the two connector routes run since slice 6 (the connect buttons).
    for (const [path, method, kind, status] of [
      ["/v1/auth/providers", "get", "none", "implemented"],
      ["/v1/auth/oauth/{provider}/start", "post", "none", "implemented"],
      ["/v1/auth/oauth/{provider}/callback", "get", "none", "implemented"],
      ["/v1/connectors/oauth/{provider}/start", "post", "session", "implemented"],
      ["/v1/connectors/oauth/{provider}/callback", "get", "none", "implemented"],
    ] as const) {
      const o = op(path, method);
      expect(o, `${method} ${path}`).toBeDefined();
      expect(o?.["x-levyrail-status"]).toBe(status);
      expect(o?.["x-levyrail-kind"]).toBe(kind);
    }
  });

  it("takes the sign-in start as a form and answers every redirect with a Location", () => {
    expect(
      Object.keys(op("/v1/auth/oauth/{provider}/start", "post")?.requestBody?.content ?? {}),
    ).toEqual(["application/x-www-form-urlencoded"]);
    for (const [path, method] of [
      ["/v1/auth/oauth/{provider}/start", "post"],
      ["/v1/auth/oauth/{provider}/callback", "get"],
      ["/v1/connectors/oauth/{provider}/callback", "get"],
    ] as const)
      expect(op(path, method)?.responses?.["303"]?.headers, path).toHaveProperty("Location");
  });
});
