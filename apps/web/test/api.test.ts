import { describe, expect, it } from "vitest";
import { ApiProblem, StaleResponse, createApiClient, readCsrfCookie } from "../src/api.js";

type Call = { url: string; init: RequestInit };

function fakeFetch(answers: (() => Response)[], calls: Call[], gate?: Promise<void>) {
  return async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: url instanceof Request ? url.url : url.toString(), init: init ?? {} });
    if (gate) await gate;
    const next = answers.shift();
    if (!next) throw new Error("no answer");
    return next();
  };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const header = (c: Call, name: string) => (c.init.headers as Record<string, string>)[name];

describe("api client (ADR-005 §2.3)", () => {
  const cookie = () => "a=1; __Host-levyrail_csrf=csrf%2Fvalue; b=2";

  it("sends X-CSRF-Token from the cookie on every write, never on reads", async () => {
    const calls: Call[] = [];
    const api = createApiClient(
      fakeFetch([() => json(200, {}), () => json(200, {}), () => json(200, {})], calls),
      cookie,
    );
    await api.request("GET", "/v1/session");
    await api.request("POST", "/v1/api-keys", { kind: "human" });
    await api.request("DELETE", "/v1/session");
    expect(calls.map((c) => header(c, "X-CSRF-Token"))).toEqual([
      undefined,
      "csrf/value",
      "csrf/value",
    ]);
    expect(calls.every((c) => c.init.credentials === "same-origin")).toBe(true);
    expect(calls.some((c) => header(c, "Authorization") !== undefined)).toBe(false);
  });

  it("sends X-CSRF-Token on the reads the API guards with it, and on no other read", async () => {
    const calls: Call[] = [];
    const paths = [
      "/v1/api-keys?limit=100",
      "/v1/report",
      "/v1/report?month=2026-12",
      "/v1/connectors/accounts",
      "/v1/api-keys/abc",
      "/v1/session",
      "/v1/reports",
      "/v1/connectors/accounts/x",
    ];
    const api = createApiClient(
      fakeFetch(
        paths.map(() => () => json(200, {})),
        calls,
      ),
      cookie,
    );
    for (const p of paths) await api.request("GET", p);
    expect(calls.map((c) => header(c, "X-CSRF-Token") !== undefined)).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("turns a problem into ApiProblem with its code", async () => {
    const api = createApiClient(
      fakeFetch([() => json(429, { code: "rate_limited", title: "Too many" })], []),
      cookie,
    );
    await expect(api.request("POST", "/v1/auth/magic-link", {})).rejects.toMatchObject({
      problem: { status: 429, code: "rate_limited" },
    });
    await expect(
      createApiClient(fakeFetch([() => new Response("", { status: 502 })], []), cookie).request(
        "GET",
        "/x",
      ),
    ).rejects.toBeInstanceOf(ApiProblem);
  });

  it("discards an answer that arrives after the tenant scope changed", async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    const api = createApiClient(fakeFetch([() => json(200, { org: "A" })], [], gate), cookie);
    const pending = api.request("GET", "/v1/actions/1");
    api.resetScope(); // e.g. signed out and in as another org while the request was in flight
    open();
    await expect(pending).rejects.toBeInstanceOf(StaleResponse);
  });

  it("reads only the exact CSRF cookie name", () => {
    expect(readCsrfCookie("levyrail_csrf=x; __Host-levyrail_csrfx=y")).toBeNull();
    expect(readCsrfCookie("__Host-levyrail_csrf=a=b")).toBe("a=b");
  });
});

describe("api client: a body that is not JSON (C4 review of #197)", () => {
  const html = (status: number) =>
    new Response("<html>bad gateway</html>", { status, headers: { "Content-Type": "text/html" } });

  it("a failed request with an HTML body is an ApiProblem with its status", async () => {
    const api = createApiClient(fakeFetch([() => html(502)], []), () => "");
    await expect(api.request("GET", "/v1/session")).rejects.toMatchObject({
      name: "ApiProblem",
      problem: { status: 502, code: "unknown" },
    });
  });

  it("a 200 with an HTML body is an ApiProblem invalid_response, never data", async () => {
    const api = createApiClient(fakeFetch([() => html(200)], []), () => "");
    await expect(api.request("GET", "/v1/session")).rejects.toMatchObject({
      name: "ApiProblem",
      problem: { status: 200, code: "invalid_response" },
    });
  });

  it("a malformed CSRF cookie sends no header instead of throwing", async () => {
    const calls: Call[] = [];
    const api = createApiClient(
      fakeFetch([() => json(403, { code: "csrf_failed" })], calls),
      () => "__Host-levyrail_csrf=%E0%A4%A",
    );
    await expect(api.request("POST", "/v1/api-keys", {})).rejects.toMatchObject({
      problem: { code: "csrf_failed" },
    });
    expect(calls.map((c) => header(c, "X-CSRF-Token"))).toEqual([undefined]);
  });
});
