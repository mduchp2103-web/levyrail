// A public verification id is a bearer link (ADR-032 §3.6a, as a receipt's is under ADR-005
// §2.11). An error that is not the route's own (the closed gate, the request out of time, an
// unrouted path below the id) is built by `problemResponse`, which names the requested path as
// `instance`: under `/public/verifications/` the id would travel in the body of an answer that may
// be stored. There the problem carries no `instance` and is `no-store`, as under
// `/public/receipts/`; every other path keeps both as before. The three cases of
// public-problem-instance.test.ts, for the second prefix (C2's OK, levyrail-ops #5 8069849708).
import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { problemAnswer, problemResponse } from "../src/problems.js";
import type { Context } from "hono";

const ID = "AbCdEfGhIjKlMnOpQrStUv";
const db = {} as never;

describe("a problem under /public/verifications/ never names the path", () => {
  it("the closed gate (503) answers with no instance and no-store, for the public verification", async () => {
    const app = createApp({ db, roleGate: () => false });
    const pub = await app.request(`/public/verifications/${ID}`);
    expect(pub.status).toBe(503);
    expect(pub.headers.get("Cache-Control")).toBe("no-store");
    const text = await pub.text();
    expect(text).not.toContain(ID);
    expect(JSON.parse(text)).not.toHaveProperty("instance");
    // Another path keeps its instance.
    const other = await app.request("/v1/verifications");
    expect(((await other.json()) as { instance?: string }).instance).toBe("/v1/verifications");
  });

  it("the request that runs out of time (503) names no path, also for an encoded, cased or doubled prefix", async () => {
    const hanging: unknown = new Proxy(function hang() {}, {
      get: (_t, prop) => (prop === "then" ? () => undefined : hanging),
      apply: () => hanging,
    });
    const app = createApp({
      db: hanging,
      apiKey: { pepper: "p".repeat(32) },
      logger: { error: () => undefined },
      now: () => new Date(),
      timeoutMs: 60,
    } as unknown as Parameters<typeof createApp>[0]);
    for (const path of [
      `/public/verifications/${ID}`,
      `/public/%76erifications/${ID}`,
      `/PUBLIC/Verifications/${ID}`,
      `//public/verifications/${ID}`,
      `/public/verifications/${ID}/anything`,
    ]) {
      const r = await app.request(path);
      const text = await r.text();
      expect([path, r.headers.get("Cache-Control")]).toEqual([path, "no-store"]);
      expect(text, path).not.toContain(ID);
      expect(JSON.parse(text), path).not.toHaveProperty("instance");
    }
    // A path that is not a public id keeps its instance.
    const other = await app.request("/v1/usage");
    expect(((await other.json()) as { instance?: string }).instance).toBe("/v1/usage");
  });

  it("problemResponse and problemAnswer agree", async () => {
    const at = (path: string) =>
      ({ req: { url: `https://api.example.com${path}`, path } }) as unknown as Context;
    const hidden = problemResponse(at(`/public/verifications/${ID}`), "rate_limited");
    expect(hidden.headers.get("Cache-Control")).toBe("no-store");
    expect(await hidden.text()).not.toContain(ID);
    const shown = problemResponse(at("/v1/verifications/abc"), "rate_limited");
    expect(shown.headers.get("Cache-Control")).toBeNull();
    expect(((await shown.json()) as { instance?: string }).instance).toBe("/v1/verifications/abc");
    expect(
      JSON.stringify(problemAnswer(at(`/public/verifications/${ID}`), "rate_limited")),
    ).not.toContain(ID);
    expect(problemAnswer(at("/v1/verifications/abc"), "rate_limited").body.instance).toBe(
      "/v1/verifications/abc",
    );
  });
});
