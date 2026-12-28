// F13-27 (C13), F10-3 (C10), F8-7 (C8), ADR-005 §17: every answer under /v1 that does not set its own
// Cache-Control carries `no-store`, so no cache keeps a signed-in person's tenant data; a route's own
// value wins; routes outside /v1 are not touched. Configuration only; two-tenant data: N/A (no tenant
// data is read: the checks are on the headers of refusals and of a fake route).
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { ApiDeps } from "../src/deps.js";
import { createApp } from "../src/index.js";

const hanging: unknown = new Proxy(function hang() {}, {
  get: (_t, prop) => (prop === "then" ? () => undefined : hanging),
  apply: () => hanging,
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

describe("Cache-Control: no-store on every /v1 answer without its own (ADR-005 §17)", () => {
  it("a refusal, a 404 and the time budget under /v1 carry no-store", async () => {
    const a = app();
    for (const [path, status] of [
      ["/v1/usage", 401],
      ["/v1/no-such-route", 404],
    ] as const) {
      const r = await a.request(path);
      expect([path, r.status]).toEqual([path, status]);
      expect([path, r.headers.get("Cache-Control")]).toEqual([path, "no-store"]);
    }
    const slow = await a.request("/v1/usage", {
      headers: { Authorization: `Bearer lr_test_aaaaaaaa_${"a".repeat(43)}` },
    });
    expect(slow.status).toBe(503);
    expect(slow.headers.get("Cache-Control")).toBe("no-store");
  });

  it("a percent-encoded /v1 reaches the same route and carries the header too", async () => {
    const a = app();
    for (const path of ["/%761/usage", "/v%31/usage"]) {
      const r = await a.request(path);
      expect([path, r.status]).toEqual([path, 401]);
      expect([path, r.headers.get("Cache-Control")]).toEqual([path, "no-store"]);
    }
  });

  it("a route's own Cache-Control wins, and a path outside /v1 is not touched", async () => {
    const a = app();
    const r = await a.request("/openapi.json");
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("public, max-age=300");
    const missing = await a.request("/no-such-page");
    expect(missing.headers.get("Cache-Control")).toBeNull();
  });

  it("the middleware only fills an empty header (unit check with a route of its own)", async () => {
    const { noStoreUnderV1 } = await import("../src/no-store.js");
    const h = new Hono();
    h.use("*", noStoreUnderV1());
    h.get("/v1/own", (c) => c.text("x", 200, { "Cache-Control": "public, max-age=60" }));
    h.get("/v1/none", (c) => c.text("x"));
    h.get("/other", (c) => c.text("x"));
    expect((await h.request("/v1/own")).headers.get("Cache-Control")).toBe("public, max-age=60");
    expect((await h.request("/v1/none")).headers.get("Cache-Control")).toBe("no-store");
    expect((await h.request("/other")).headers.get("Cache-Control")).toBeNull();
  });
});
