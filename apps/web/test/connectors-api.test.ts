// The client calls of the Connectors page (spec §6.6a, ADR-011 §2.5, ADR-011c), through the real
// `ApiClient` with a scripted fetch:
// - `GET /v1/connectors/accounts` is read exactly as `ConnectorAccountList`: no other key, each
//   field of its type, no id twice. Anything else is `invalid_response`.
// - `DELETE /v1/connectors/accounts/{id}` must answer the account asked for, revoked.
// - Both starts answer exactly `{ authorize_url }`, an https URL; the WooCommerce start sends
//   exactly `{ store }`. Every call carries the CSRF token.
// - No org or user id is ever sent: the org is the session's (hard rule 2).
// - The sentences after `?connected=` and `?error=`, and the address cleaned after reading them.
// Two tenants: accounts of org A and of org B.
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, createApiClient } from "../src/api.js";
import {
  CONNECT_ERRORS,
  CONNECT_ERROR_SENTENCES,
  connectResultOf,
  createConnectorsApi,
  forgetConnectResult,
  readAccountList,
  takeConnectResult,
  UNKNOWN_CONNECT_ERROR,
} from "../src/connectors.js";

const A1 = "00000000-0000-4000-8000-0000000000a1";
const A2 = "00000000-0000-4000-8000-0000000000a2";
const B1 = "00000000-0000-4000-8000-0000000000b1";
const ORG_A = "00000000-0000-4000-8000-00000000000a";
const USER_A = "00000000-0000-4000-8000-0000000000aa";

const account = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  provider: "notion",
  label: "Notion workspace",
  host: null,
  created_at: "2026-12-01T10:00:00Z",
  revoked_at: null,
  ...over,
});

interface Sent {
  method: string;
  path: string;
  headers: Headers;
  body: string | undefined;
}
function script(answers: Array<{ status?: number; body?: unknown }>) {
  const sent: Sent[] = [];
  let i = 0;
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      method: init?.method ?? "GET",
      path: url instanceof Request ? url.url : url.toString(),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    const a = answers[i++] ?? {};
    return Promise.resolve(
      new Response(JSON.stringify(a.body ?? {}), {
        status: a.status ?? 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  };
  const client = createApiClient(fetchImpl, () => "__Host-levyrail_csrf=c");
  return { api: createConnectorsApi(client), sent };
}
const code = async (p: Promise<unknown>) => {
  const err: unknown = await p.then(
    () => null,
    (e: unknown) => e,
  );
  return err instanceof ApiProblem ? err.problem.code : String(err);
};

describe("the account list reader", () => {
  it.each([
    ["org A", [account(A1), account(A2, { revoked_at: "2026-12-02T10:00:00.123Z" })]],
    ["org B", [account(B1, { provider: "woocommerce", host: "shop.b.example" })]],
    ["empty", []],
  ])("reads %s exactly", async (_, data) => {
    const { api, sent } = script([{ body: { data, more: true } }]);
    expect(await api.listConnectorAccounts()).toEqual({ data, more: true });
    expect(sent[0]?.method).toBe("GET");
    expect(sent[0]?.path).toBe("/v1/connectors/accounts");
    expect(sent[0]?.headers.get("X-CSRF-Token")).toBe("c");
  });

  it.each([
    ["an extra key on the list", { data: [], more: false, org_id: ORG_A }],
    ["no more", { data: [] }],
    ["more not a boolean", { data: [], more: "no" }],
    ["data not an array", { data: {}, more: false }],
    ["an extra key on a row", { data: [{ ...account(A1), secret: "x" }], more: false }],
    ["a missing key on a row", { data: [{ ...account(A1), host: undefined }], more: false }],
    ["an id that is no uuid", { data: [account("a1")], more: false }],
    ["a provider that is a number", { data: [account(A1, { provider: 7 })], more: false }],
    ["an empty provider", { data: [account(A1, { provider: "" })], more: false }],
    ["an empty label", { data: [account(A1, { label: "" })], more: false }],
    ["a label of 81", { data: [account(A1, { label: "x".repeat(81) })], more: false }],
    ["a host that is a number", { data: [account(A1, { host: 1 })], more: false }],
    [
      "a time with an offset",
      { data: [account(A1, { created_at: "2026-12-01T10:00:00+01:00" })], more: false },
    ],
    ["a revoked_at that is a word", { data: [account(A1, { revoked_at: "yes" })], more: false }],
    ["the same id twice", { data: [account(A1), account(A1)], more: false }],
    ["101 rows", { data: Array.from({ length: 101 }, () => account(A1)), more: false }],
    ["null", null],
    ["an array", []],
  ])("refuses %s (invalid_response)", (_, body) => {
    expect(() => readAccountList(body)).toThrow(ApiProblem);
    try {
      readAccountList(body);
    } catch (e) {
      expect((e as ApiProblem).problem).toEqual({ status: 200, code: "invalid_response" });
    }
  });

  it("a 101-row refusal is not about duplicates: distinct ids are refused too", () => {
    const ids = Array.from(
      { length: 101 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    expect(() => readAccountList({ data: ids.map((id) => account(id)), more: true })).toThrow(
      ApiProblem,
    );
    expect(
      readAccountList({ data: ids.slice(0, 100).map((id) => account(id)), more: true }).data,
    ).toHaveLength(100);
  });
});

describe("revoke", () => {
  it("sends DELETE with the id in its segment and reads the revoked row", async () => {
    const row = account(A1, { revoked_at: "2026-12-03T10:00:00Z", withdrawn_public_links: 0 });
    const { api, sent } = script([{ body: row }]);
    expect(await api.revokeConnectorAccount(A1)).toEqual(row);
    expect(sent[0]?.method).toBe("DELETE");
    expect(sent[0]?.path).toBe(`/v1/connectors/accounts/${A1}`);
    expect(sent[0]?.body).toBeUndefined();
    expect(sent[0]?.headers.get("X-CSRF-Token")).toBe("c");
  });

  it.each([
    ["another account", account(B1, { revoked_at: "2026-12-03T10:00:00Z" })],
    ["the account still live", account(A1)],
    ["an extra key", { ...account(A1, { revoked_at: "2026-12-03T10:00:00Z" }), org_id: ORG_A }],
  ])("refuses %s (invalid_response)", async (_, body) => {
    const { api } = script([{ body }]);
    expect(await code(api.revokeConnectorAccount(A1))).toBe("invalid_response");
  });

  it("a refusal stays the server's", async () => {
    const { api } = script([{ status: 404, body: { code: "not_found" } }]);
    expect(await code(api.revokeConnectorAccount(A1))).toBe("not_found");
  });
});

describe("the starts", () => {
  it("Notion: POST to its start, no org or user, answers the https address", async () => {
    const { api, sent } = script([
      { body: { authorize_url: "https://api.notion.com/v1/oauth/authorize?x=1" } },
    ]);
    expect(await api.startNotionConnect()).toBe("https://api.notion.com/v1/oauth/authorize?x=1");
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.path).toBe("/v1/connectors/oauth/notion/start");
    expect(JSON.parse(sent[0]?.body ?? "null")).toEqual({});
    expect(sent[0]?.headers.get("X-CSRF-Token")).toBe("c");
  });

  it("WooCommerce: the body is exactly { store }", async () => {
    const { api, sent } = script([
      { body: { authorize_url: "https://shop.a.example/wc-auth/v1/authorize" } },
    ]);
    expect(await api.startWooCommerceConnect("https://shop.a.example")).toBe(
      "https://shop.a.example/wc-auth/v1/authorize",
    );
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.path).toBe("/v1/connectors/woocommerce/start");
    expect(JSON.parse(sent[0]?.body ?? "null")).toEqual({ store: "https://shop.a.example" });
    expect(sent[0]?.headers.get("X-CSRF-Token")).toBe("c");
  });

  it.each([
    ["an http address", { authorize_url: "http://api.notion.com/x" }],
    ["a javascript address", { authorize_url: "javascript:alert(1)" }],
    ["no address", {}],
    ["not a URL", { authorize_url: "notion" }],
    ["an extra key", { authorize_url: "https://api.notion.com/x", state: "s" }],
  ])("refuses %s (invalid_response)", async (_, body) => {
    const notion = script([{ body }]);
    expect(await code(notion.api.startNotionConnect())).toBe("invalid_response");
    const store = script([{ body }]);
    expect(await code(store.api.startWooCommerceConnect("https://shop.a.example"))).toBe(
      "invalid_response",
    );
  });

  it("no request names an org or a user", async () => {
    const { api, sent } = script([
      { body: { data: [], more: false } },
      { body: account(A1, { revoked_at: "2026-12-03T10:00:00Z", withdrawn_public_links: 0 }) },
      { body: { authorize_url: "https://api.notion.com/x" } },
      { body: { authorize_url: "https://shop.a.example/x" } },
    ]);
    await api.listConnectorAccounts();
    await api.revokeConnectorAccount(A1);
    await api.startNotionConnect();
    await api.startWooCommerceConnect("https://shop.a.example");
    expect(sent).toHaveLength(4);
    for (const s of sent) {
      const all = `${s.path} ${s.body ?? ""} ${[...s.headers].join(" ")}`;
      expect(all).not.toContain(ORG_A);
      expect(all).not.toContain(USER_A);
      expect(all).not.toMatch(/org|user/i);
    }
  });
});

describe("the sentences after a connect", () => {
  it("the closed list has ten codes, each with its own sentence", () => {
    expect([...CONNECT_ERRORS]).toEqual([
      "oauth_denied",
      "oauth_failed",
      "provider_unavailable",
      "scope_refused",
      "connector_exists",
      "credential_refused",
      "insufficient_role",
      "key_can_write",
      "key_check_failed",
      "rest_unavailable",
    ]);
    const sentences = CONNECT_ERRORS.map((c) => CONNECT_ERROR_SENTENCES[c]);
    expect(new Set(sentences).size).toBe(10);
    for (const s of sentences) expect(s).not.toBe(UNKNOWN_CONNECT_ERROR);
  });

  it.each(CONNECT_ERRORS.map((c) => [c]))("?error=%s says its sentence", (c) => {
    expect(connectResultOf(`?error=${c}`)).toEqual({
      kind: "error",
      sentence: CONNECT_ERROR_SENTENCES[c],
    });
  });

  const KEY = "revoke it under WooCommerce → Settings → Advanced → REST API.";
  it("oauth_failed ends with the exact sentence about a key left in a store", () => {
    expect(connectResultOf("?error=oauth_failed")?.sentence).toMatch(
      / If you were connecting a WooCommerce store, a key named Levyrail may be left in it: revoke it under WooCommerce → Settings → Advanced → REST API\.$/,
    );
  });
  it.each(["key_can_write", "key_check_failed"])("%s says the key may be left", (c) => {
    const s = connectResultOf(`?error=${c}`)?.sentence ?? "";
    expect(s).toContain("A key named Levyrail may be left in the store");
    expect(s.endsWith(KEY)).toBe(true);
  });
  it.each(["oauth_denied", "scope_refused", "connector_exists", "rest_unavailable"])(
    "%s says nothing about a key left",
    (c) => {
      expect(connectResultOf(`?error=${c}`)?.sentence).not.toContain("key named Levyrail");
    },
  );
  it("rest_unavailable is the store's sentence", () => {
    expect(connectResultOf("?error=rest_unavailable")?.sentence).toBe(
      "The store does not answer on the WooCommerce REST API. Turn on pretty permalinks and check that WooCommerce is active.",
    );
  });

  it.each(["nope", "", "OAUTH_DENIED", "constructor", "__proto__", "<b>x</b>"])(
    "an unknown code (%s) gets the generic sentence",
    (c) => {
      expect(connectResultOf(`?error=${encodeURIComponent(c)}`)).toEqual({
        kind: "error",
        sentence: UNKNOWN_CONNECT_ERROR,
      });
    },
  );

  it.each([
    ["notion", "Connected: Notion."],
    ["woocommerce", "Connected: WooCommerce."],
    ["shopify", "Connected: Shopify."],
  ])("?connected=%s says %s", (p, s) => {
    expect(connectResultOf(`?connected=${p}`)).toEqual({ kind: "connected", sentence: s });
  });
  it.each(["evil", "", "constructor", "<b>x</b>", "Notion"])(
    "?connected=%s, not a known provider, says nothing",
    (p) => {
      expect(connectResultOf(`?connected=${encodeURIComponent(p)}`)).toBeNull();
    },
  );
  it("an error wins over a connected", () => {
    expect(connectResultOf("?connected=notion&error=oauth_denied")?.kind).toBe("error");
  });
});

describe("the address after a connect", () => {
  const workspaceA = {};
  const workspaceB = {};
  afterEach(() => {
    forgetConnectResult();
    window.history.replaceState(null, "", "/");
  });

  it("is read once, then the query leaves the address bar", () => {
    window.history.replaceState(null, "", "/connectors?error=oauth_denied");
    expect(takeConnectResult(workspaceA)?.sentence).toBe(CONNECT_ERROR_SENTENCES.oauth_denied);
    expect(window.location.pathname).toBe("/connectors");
    expect(window.location.search).toBe("");
    // The same answer until forgotten, then none: a reload does not say it again.
    expect(takeConnectResult(workspaceA)?.sentence).toBe(CONNECT_ERROR_SENTENCES.oauth_denied);
    forgetConnectResult();
    expect(takeConnectResult(workspaceA)).toBeNull();
  });

  it("a result read under one workspace is never shown to another", () => {
    window.history.replaceState(null, "", "/connectors?error=oauth_denied");
    expect(takeConnectResult(workspaceA)?.sentence).toBe(CONNECT_ERROR_SENTENCES.oauth_denied);
    // The same tab, switched to workspace B before the page forgot it.
    expect(takeConnectResult(workspaceB)).toBeNull();
    // And it is gone for A too: it was dropped, not parked.
    expect(takeConnectResult(workspaceA)).toBeNull();
  });

  it("the query of another path is left alone", () => {
    window.history.replaceState(null, "", "/keys?error=oauth_denied");
    expect(takeConnectResult(workspaceA)).toBeNull();
    expect(window.location.search).toBe("?error=oauth_denied");
  });

  it("an unknown provider is cleaned too", () => {
    window.history.replaceState(null, "", "/connectors?connected=evil");
    expect(takeConnectResult(workspaceA)).toBeNull();
    expect(window.location.search).toBe("");
  });
});
