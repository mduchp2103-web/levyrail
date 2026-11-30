// LEV-014 (issue #314, C2): the document and the routes of the app agree, with EVERY optional
// dependency wired. A route that exists only when a dependency is passed (the sign-in and session
// routes) cannot hide from this test the way it hid from the harness app of apps/api, which passes
// none. Nothing is called: the routes are only listed.
import { createApp } from "@levyrail/api";
import { describe, expect, it } from "vitest";
import { loadDoc, operations } from "./doc.js";

const app = createApp({
  db: {} as never,
  session: { sessionSecret: "s".repeat(32) },
  auth: {
    authDb: {} as never,
    limitDb: {} as never,
    humanCheck: {} as never,
    emailSender: {} as never,
    ipHashKey: "k".repeat(32),
    appOrigin: "https://app.example.test",
  },
});

/** `GET /v1/actions/{id}`: the form of the document, for a route registered as `/v1/actions/:id`. */
const routes = new Set(
  app.routes
    .filter((r) => r.method !== "ALL")
    .map((r) => `${r.method} ${r.path.replace(/:([A-Za-z_]+)/g, "{$1}")}`),
);
const doc = loadDoc();
const documented = operations(doc, { legacy: false });
const key = (o: { method: string; path: string }) => `${o.method} ${o.path}`;
/** Probes of the deployment, not the public contract. */
const PROBES = new Set(["GET /ready"]);

describe("the routes of the app, every dependency wired", () => {
  it("include the routes that exist only behind an optional dependency", () => {
    // if these two are missing the test would not see what it exists to see
    for (const route of ["POST /v1/auth/magic-link", "GET /v1/session", "DELETE /v1/session"])
      expect(routes, route).toContain(route);
  });

  it("are all in the OpenAPI document (a route that is not documented is not a contract)", () => {
    const inDoc = new Set(documented.map(key));
    const missing = [...routes].filter((r) => !PROBES.has(r) && !inDoc.has(r)).sort();
    expect(missing).toEqual([]);
  });

  it("include every operation the document says is implemented", () => {
    const implemented = documented
      .filter(
        (o) => (o.op as { "x-levyrail-status"?: string })["x-levyrail-status"] === "implemented",
      )
      .map(key);
    expect(implemented.length).toBeGreaterThan(3);
    expect(implemented.filter((r) => !routes.has(r)).sort()).toEqual([]);
  });
});
