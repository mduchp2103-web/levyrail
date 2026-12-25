// A public receipt id is a bearer link (ADR-005 §2.11). An error that is not the route's own
// (the request out of time, the database login not checked, a rate limit) was built by
// `problemResponse`, which names the requested path as `instance`: the id then travelled in the
// body of a cacheable-looking answer (finding C4 nit (c), 8052953055). Under `/public/receipts/`
// the problem carries no `instance` and is `no-store`; every other path keeps both as before.
import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { problemAnswer, problemResponse } from "../src/problems.js";
import type { Context } from "hono";

const ID = "AbCdEfGhIjKlMnOpQrStUv";
const db = {} as never;

describe("a problem under /public/receipts/ never names the path", () => {
  it("the closed gate (503) answers with no instance and no-store, for the public receipt only", async () => {
    const app = createApp({ db, roleGate: () => false });
    const pub = await app.request(`/public/receipts/${ID}`);
    expect(pub.status).toBe(503);
    expect(pub.headers.get("Cache-Control")).toBe("no-store");
    const text = await pub.text();
    expect(text).not.toContain(ID);
    expect(JSON.parse(text)).not.toHaveProperty("instance");
    // Another path keeps its instance, and the public openapi path is not a receipt.
    const other = await app.request("/v1/actions");
    expect(((await other.json()) as { instance?: string }).instance).toBe("/v1/actions");
  });

  it("problemResponse and problemAnswer agree", async () => {
    const at = (path: string) =>
      ({ req: { url: `https://api.example.com${path}` } }) as unknown as Context;
    const hidden = problemResponse(at(`/public/receipts/${ID}`), "rate_limited");
    expect(hidden.headers.get("Cache-Control")).toBe("no-store");
    expect(await hidden.text()).not.toContain(ID);
    const shown = problemResponse(at("/v1/actions/abc"), "rate_limited");
    expect(shown.headers.get("Cache-Control")).toBeNull();
    expect(((await shown.json()) as { instance?: string }).instance).toBe("/v1/actions/abc");
    expect(
      JSON.stringify(problemAnswer(at(`/public/receipts/${ID}`), "rate_limited")),
    ).not.toContain(ID);
    expect(problemAnswer(at("/v1/actions/abc"), "rate_limited").body.instance).toBe(
      "/v1/actions/abc",
    );
  });
});
