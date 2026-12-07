// LEV-005a: what stays of the old api.test.ts / flow.test.ts once the tax routes are archived —
// health, the generic 404, the archived paths gone, and openapi.json in sync with its source.
import { readFileSync } from "node:fs";
import { PROBLEM_CONTENT_TYPE, Problem } from "@levyrail/contracts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { renderOpenApi } from "../src/index.js";
import { setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

async function expectNotFound(res: Response) {
  expect(res.status).toBe(404);
  expect(res.headers.get("Content-Type")).toBe(PROBLEM_CONTENT_TYPE);
  expect(Problem.parse(await res.json()).code).toBe("not_found");
}

it("/health answers without a key", async () => {
  const res = await t.app.request("/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ status: "ok" });
});

it("an unknown path is the generic 404 problem", async () => {
  await expectNotFound(await t.app.request("/nope"));
});

it("the archived tax routes are gone (404, no key needed to find out)", async () => {
  const gone: [string, string][] = [
    ["POST", "/v1/quotes"],
    ["POST", "/v1/quotes/qt_00000000-0000-7000-8000-000000000000/bind"],
    ["GET", "/.well-known/levyrail-jwks.json"],
    ["GET", "/v1/receipts/rcpt_00000000-0000-7000-8000-000000000000"],
    ["POST", "/v1/connectors/x402/webhooks"],
    ["POST", "/v1/connectors/generic/events"],
  ];
  // Every method, not only the one each route had: nothing may still answer under these paths.
  for (const [, path] of gone)
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      const res = await t.app.request(path, {
        method,
        body: method === "GET" || method === "DELETE" ? null : "{}",
      });
      expect([method, path, res.status]).toEqual([method, path, 404]);
      await expectNotFound(res);
    }
});

it("an action route without a key, or with an unknown well-formed key, is 401 with WWW-Authenticate", async () => {
  const url = "/v1/actions/01900000-0000-7000-8000-000000000000";
  const unknown = `lr_test_abcd1234_${"A".repeat(43)}`;
  for (const headers of [{}, { Authorization: `Bearer ${unknown}` }] as Record<string, string>[]) {
    const res = await t.app.request(url, { headers });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(Problem.parse(await res.json()).code).toBe("unauthorized");
  }
});

it("openapi.json is what the contracts generate, with no tax path or schema", () => {
  const committed = JSON.parse(
    readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
  ) as { paths: Record<string, unknown>; components: { schemas: Record<string, unknown> } };
  expect(committed).toEqual(JSON.parse(renderOpenApi()));
  expect(
    Object.keys(committed.paths).filter((p) =>
      /quote|jwks|\/v1\/receipts\/\{|\/v1\/connectors\/(generic|x402)\//.test(p),
    ),
  ).toEqual([]);
  expect(
    Object.keys(committed.components.schemas).filter((s) =>
      /Quote|EvidenceReceipt|Payment/.test(s),
    ),
  ).toEqual([]);
});
