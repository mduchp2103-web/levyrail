// Finding X3 (ops #2 7842969021, C14 8055140133): the API sets the four security headers on every
// answer that does not set its own: a 200, a 404, the 503 of the closed gate and of the time budget,
// a refusal. A route's own value wins. Configuration only; two-tenant data: N/A (no tenant data is read).
import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { SECURITY_HEADERS, withSecurityHeaders } from "../src/security-headers.js";
import type { ApiDeps } from "../src/deps.js";

const hanging: unknown = new Proxy(function hang() {}, {
  get: (_t, prop) => (prop === "then" ? () => undefined : hanging),
  apply: () => hanging,
});
const broken: unknown = new Proxy(function fail() {}, {
  get: () => {
    throw new Error("database canary-77");
  },
  apply: () => {
    throw new Error("database canary-77");
  },
});
const app = (over: Partial<ApiDeps> = {}) =>
  createApp({
    db: hanging,
    apiKey: { pepper: "p".repeat(32) },
    logger: { error: () => undefined },
    now: () => new Date(),
    timeoutMs: 60,
    ...over,
  } as unknown as ApiDeps);

const expectAll = (res: Response, label: string) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS))
    expect([label, name, res.headers.get(name)]).toEqual([label, name, value]);
};

describe("security headers on every answer of the API", () => {
  it("a 200, a 404, a refusal, the closed gate and the time budget all carry the four", async () => {
    const a = app();
    const health = await a.request("/health");
    expect(health.status).toBe(200);
    expectAll(health, "health");
    const missing = await a.request("/v1/no-such-route");
    expect(missing.status).toBe(404);
    expectAll(missing, "404");
    const refused = await a.request("/v1/usage");
    expect(refused.status).toBe(401);
    expectAll(refused, "401");
    const gate = await app({ roleGate: () => false }).request("/v1/usage");
    expect(gate.status).toBe(503);
    expectAll(gate, "closed gate");
    const slow = await a.request("/v1/usage", {
      headers: { Authorization: `Bearer lr_test_aaaaaaaa_${"a".repeat(43)}` },
    });
    expect(slow.status).toBe(503);
    expectAll(slow, "time budget");
  });

  it("an unexpected error (500, the onError path) carries them too, and the canary stays out", async () => {
    const res = await app({ db: broken as never }).request("/v1/usage", {
      headers: { Authorization: `Bearer lr_test_aaaaaaaa_${"a".repeat(43)}` },
    });
    expect(res.status).toBe(500);
    expectAll(res, "500");
    expect(await res.text()).not.toContain("canary-77");
  });

  it("the values are the ones the pen test asks for", () => {
    expect(SECURITY_HEADERS["Content-Security-Policy"]).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(SECURITY_HEADERS["Strict-Transport-Security"]).toBe("max-age=31536000");
    expect(SECURITY_HEADERS["Referrer-Policy"]).toBe("no-referrer");
    expect(SECURITY_HEADERS["X-Content-Type-Options"]).toBe("nosniff");
  });

  it("a header the route set stays, the others are added, and an immutable answer is copied", () => {
    const own = new Response("a,b", {
      headers: { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin" },
    });
    const out = withSecurityHeaders(own);
    expect(out).toBe(own);
    expect(out.headers.get("Referrer-Policy")).toBe("same-origin");
    expect(out.headers.get("Content-Security-Policy")).toBe(
      SECURITY_HEADERS["Content-Security-Policy"],
    );
    // `Response.redirect` has immutable headers.
    const redirect = Response.redirect("https://example.com/x", 303);
    const copy = withSecurityHeaders(redirect);
    expect(copy.status).toBe(303);
    expect(copy.headers.get("Location")).toBe("https://example.com/x");
    expectAll(copy, "redirect");
    // The full set already there: the same object, nothing touched.
    const full = new Response("x", { headers: { ...SECURITY_HEADERS } });
    expect(withSecurityHeaders(full)).toBe(full);
  });
});
