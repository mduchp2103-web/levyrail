// docs/integrations/agent-discovery.md §4.2, docs/api-spec-v1.md §6.6h: `GET /openapi.json` serves the
// public projection of the API's own OpenAPI document, and only that. Proved on a small document
// (what is kept, what is dropped, which components survive, which `internal` branches go) and on the
// real one (every kept operation is `implemented` and not a dashboard route; no `planned`, `internal`
// or dashboard operation is there; every reference resolves; the answer is the same as the function's
// own, byte for byte, so the generator of `llms-full.txt` cannot drift from it); the route answers
// with no credential and the five-minute public cache, serves the same to two tenants' credentials
// (it is global and public: no tenant data is read), reads no table (a closed role gate answers
// before the limiter touches the database; with the gate open the per-IP public limiter is on the
// path), and only GET is served. No tenant data: the two-tenant rule has nothing to hold here.
import type { Db } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { buildOpenApi, createApp } from "../src/index.js";
import { publicOpenApi } from "../src/openapi-public.js";

type Json = Record<string, unknown>;
const op = (status: string, extra: Json = {}): Json => ({
  "x-levyrail-status": status,
  security: [{ apiKey: [] }],
  responses: {
    "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/A" } } } },
  },
  ...extra,
});
const doc: Json = {
  openapi: "3.1.0",
  info: { title: "t", version: "1" },
  paths: {
    "/live": { get: op("implemented"), post: op("planned") },
    "/dash": {
      get: op("implemented", {
        "x-levyrail-audience": "dashboard",
        security: [{ sessionCookie: [] }],
      }),
    },
    "/soon": { get: op("planned") },
    "/inner": { get: op("internal") },
    "/choice": {
      parameters: [{ $ref: "#/components/parameters/X" }],
      get: {
        "x-levyrail-status": "implemented",
        security: [],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    { $ref: "#/components/schemas/B" },
                    { $ref: "#/components/schemas/Inner" },
                  ],
                },
              },
            },
          },
        },
      },
    },
  },
  components: {
    parameters: {
      X: { name: "x", in: "query", schema: { type: "string" } },
      UnusedP: { name: "u", in: "query", schema: { type: "string" } },
    },
    securitySchemes: {
      apiKey: { type: "http", scheme: "bearer" },
      sessionCookie: { type: "apiKey", in: "cookie", name: "s" },
    },
    schemas: {
      A: {
        type: "object",
        properties: {
          b: { $ref: "#/components/schemas/B" },
          c: { anyOf: [{ $ref: "#/components/schemas/Inner" }, { type: "null" }] },
        },
      },
      B: { type: "string" },
      OnlyDashboard: { type: "object" },
      Inner: { type: "object", "x-levyrail-status": "internal" },
    },
  },
};
const copy = JSON.stringify(doc);

describe("publicOpenApi (agent discovery §4.2)", () => {
  const out = publicOpenApi(doc) as {
    paths: Json;
    components: { schemas: Json; securitySchemes: Json };
  };

  it("keeps an implemented, non-dashboard operation and drops the others of the same path", () => {
    expect(Object.keys(out.paths)).toEqual(["/live", "/choice"]);
    expect(Object.keys(out.paths["/live"] as Json)).toEqual(["get"]);
  });

  it("drops planned, internal and dashboard operations, and a path left with none", () => {
    for (const p of ["/dash", "/soon", "/inner"]) expect(out.paths[p]).toBeUndefined();
  });

  it("keeps the components a kept operation reaches, through other components, and no others", () => {
    expect(Object.keys(out.components.schemas)).toEqual(["A", "B"]);
    expect(out.components.schemas.OnlyDashboard).toBeUndefined();
  });

  it("drops a oneOf branch that points at an internal component, and the component with it", () => {
    const schema = (out.paths["/choice"] as { get: { responses: Json } }).get.responses["200"] as {
      content: { "application/json": { schema: { oneOf: Json[] } } };
    };
    expect(schema.content["application/json"].schema.oneOf).toEqual([
      { $ref: "#/components/schemas/B" },
    ]);
    expect(out.components.schemas.Inner).toBeUndefined();
  });

  it("keeps only the security schemes a kept operation names, and a path-level parameter", () => {
    expect(Object.keys(out.components.securitySchemes)).toEqual(["apiKey"]);
    expect((out.paths["/choice"] as Json).parameters).toEqual([
      { $ref: "#/components/parameters/X" },
    ]);
    // a reached component of another kind is kept, and an unreached one is not
    expect(Object.keys((out.components as Json).parameters as Json)).toEqual(["X"]);
  });

  it("an anyOf branch that is internal goes too, inside a reached component", () => {
    const a = out.components.schemas.A as { properties: { c: { anyOf: Json[] } } };
    expect(a.properties.c.anyOf).toEqual([{ type: "null" }]);
  });

  it("refuses to build when an internal component is referenced outside a oneOf or anyOf", () => {
    const bad = JSON.parse(JSON.stringify(doc)) as { components: { schemas: Json } };
    bad.components.schemas.B = { type: "array", items: { $ref: "#/components/schemas/Inner" } };
    expect(() => publicOpenApi(bad)).toThrow(/internal/);
  });

  it("copies: the document it is given is not changed", () => {
    expect(JSON.stringify(doc)).toBe(copy);
  });

  it("is deterministic, and keeps the document's own top-level members and order", () => {
    expect(JSON.stringify(publicOpenApi(doc))).toBe(JSON.stringify(publicOpenApi(doc)));
    expect(Object.keys(out)).toEqual(["openapi", "info", "paths", "components"]);
  });
});

describe("the public projection of the real document", () => {
  const real = buildOpenApi();
  const pub = publicOpenApi(real) as {
    paths: Record<string, Record<string, Json>>;
    components: Json;
  };
  const ops = Object.entries(pub.paths).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([k]) => ["get", "put", "post", "delete", "patch"].includes(k))
      .map(([method, o]) => ({ path, method, o })),
  );

  it("holds only implemented operations that are not dashboard routes", () => {
    expect(ops.length).toBeGreaterThan(10);
    for (const { o } of ops) {
      expect(o["x-levyrail-status"]).toBe("implemented");
      expect(o["x-levyrail-audience"]).not.toBe("dashboard");
    }
  });

  it("leaves out a planned route, an internal one and a dashboard one", () => {
    const text = JSON.stringify(pub.paths);
    expect(pub.paths["/public/metrics"]).toBeUndefined(); // planned
    expect(pub.paths["/v1/connectors/mailchimp/connect"]).toBeUndefined(); // planned and dashboard
    expect(pub.paths["/v1/connectors/accounts"]).toBeUndefined(); // dashboard
    expect(text).not.toContain('"x-levyrail-status":"planned"');
    expect(text).not.toContain('"x-levyrail-status":"internal"');
  });

  it("keeps the agent's own routes, the public receipt and the keys, and itself", () => {
    expect(pub.paths["/v1/actions"]).toBeDefined();
    expect(pub.paths["/.well-known/levyrail-receipt-keys.json"]).toBeDefined();
    expect(pub.paths["/openapi.json"]).toBeDefined();
  });

  it("no kept summary or description names the internal demo or an internal body", () => {
    const text = JSON.stringify(pub.paths).toLowerCase();
    expect(text).not.toContain("internal demo");
    expect(text).not.toContain("managed cms.publish_post");
  });

  it("every reference resolves inside the projection", () => {
    const text = JSON.stringify(pub);
    const refs = new Set(
      [...text.matchAll(/"\$ref":"#\/components\/([A-Za-z]+)\/([^"]+)"/g)].map(
        (m) => `${m[1]}/${m[2]}`,
      ),
    );
    expect(refs.size).toBeGreaterThan(0);
    for (const r of refs) {
      const [kind = "", name = ""] = r.split("/");
      expect((pub.components[kind] as Json | undefined)?.[name], r).toBeDefined();
    }
  });
});

const BASE = { apiKey: { pepper: "p".repeat(40) } };
const get = (app: ReturnType<typeof createApp>, init?: RequestInit) =>
  app.request("/openapi.json", init);

describe("GET /openapi.json", () => {
  const app = createApp({ db: {} as unknown as Db, ...BASE });

  it("answers 200 with the projection, the public cache and no credential", async () => {
    const res = await get(app);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual(JSON.parse(JSON.stringify(publicOpenApi(buildOpenApi()))));
  });

  it("serves the same to two tenants' credentials: it is global and public, nothing is read for them", async () => {
    const a = await (
      await get(app, { headers: { authorization: "Bearer lr_live_aaaaaaaa_x" } })
    ).text();
    const b = await (
      await get(app, { headers: { authorization: "Bearer lr_live_bbbbbbbb_y" } })
    ).text();
    expect(a).toBe(b);
    expect(a).toBe(await (await get(app)).text());
  });

  it("a closed role gate answers first (503, Retry-After 5) and the database is never touched", async () => {
    let touched = 0;
    const db = new Proxy(
      {},
      {
        get: () => {
          touched += 1;
          throw new Error("the database must not be used");
        },
      },
    ) as unknown as Db;
    const gated = createApp({
      db,
      ...BASE,
      roleGate: () => false,
      rateLimit: {
        ipHashKey: "k".repeat(32),
        trustedProxyHops: 0,
        socketAddress: () => "203.0.113.9",
      },
    });
    const res = await get(gated);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(touched).toBe(0);
  });

  it("with the gate open the per-IP public limiter is on the path: a database that cannot count makes it a 503 (without the limiter it is a 200)", async () => {
    const broken = { execute: () => Promise.reject(new Error("down")) } as unknown as Db;
    const deps = { db: broken, ...BASE, roleGate: () => true };
    expect((await get(createApp(deps))).status).toBe(200);
    const limited = createApp({
      ...deps,
      rateLimit: {
        ipHashKey: "k".repeat(32),
        trustedProxyHops: 0,
        socketAddress: () => "203.0.113.9",
      },
    });
    const res = await get(limited);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
  });

  it("only GET is served", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await get(app, { method });
      expect([404, 405]).toContain(res.status);
    }
  });
});
