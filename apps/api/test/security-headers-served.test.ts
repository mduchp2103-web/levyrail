// Finding X3 over a REAL socket: `serve()` of @hono/node-server replaces the global `Response` with
// its own lightweight class, whose headers behave differently from the native ones: a middleware that
// assigns `c.res` after `next()` can lose headers set in place earlier (RateLimit-*, Levyrail-Session).
// `app.request()` uses the native class and cannot show it, so this file starts the server as
// `main.ts` does. Review of #2271 (blocking finding). Two-tenant data: N/A (no tenant data is read).
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { SECURITY_HEADERS } from "../src/security-headers.js";
import type { ApiDeps } from "../src/deps.js";

const hanging: unknown = new Proxy(function hang() {}, {
  get: (_t, prop) => (prop === "then" ? () => undefined : hanging),
  apply: () => hanging,
});

let base = "";
let close = (): void => undefined;
beforeAll(async () => {
  const app = createApp({
    db: hanging,
    apiKey: { pepper: "p".repeat(32) },
    logger: { error: () => undefined },
    now: () => new Date(),
    timeoutMs: 60,
  } as unknown as ApiDeps);
  const server = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  close = () => {
    server.close();
  };
});
afterAll(() => {
  close();
});

describe("security headers over the real server", () => {
  it("a 200, a 404, a 401 and the time budget 503 carry the four headers", async () => {
    const answers = [
      ["/health", 200, {}],
      ["/v1/no-such-route", 404, {}],
      ["/v1/usage", 401, {}],
      ["/v1/usage", 503, { Authorization: `Bearer lr_test_aaaaaaaa_${"a".repeat(43)}` }],
    ] as const;
    for (const [path, status, headers] of answers) {
      const res = await fetch(`${base}${path}`, { headers });
      expect([path, res.status]).toEqual([path, status]);
      for (const [name, value] of Object.entries(SECURITY_HEADERS))
        expect([path, name, res.headers.get(name)]).toEqual([path, name, value]);
    }
  });
});
