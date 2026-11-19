import type { PGlite } from "@electric-sql/pglite";
import { PROBLEM_CONTENT_TYPE, Problem, QuoteResponse, verifyQuote } from "@levyrail/contracts";
import { taxQuotes } from "@levyrail/db";
import type { JSONWebKeySet } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NOW, idemKey, must, post, request, setup } from "./harness.js";

let t: Awaited<ReturnType<typeof setup>>;
let client: PGlite;
beforeEach(async () => {
  t = await setup();
  client = t.client;
});
afterEach(async () => {
  await client.close();
});

const bearer = (k: string) => ({ Authorization: `Bearer ${k}` });

async function expectProblem(res: Response, code: string, status: number) {
  expect(res.status).toBe(status);
  expect(res.headers.get("Content-Type")).toBe(PROBLEM_CONTENT_TYPE);
  const body: unknown = await res.json();
  const p = Problem.parse(body);
  expect(p.code).toBe(code);
  expect(JSON.stringify(body)).not.toMatch(/stack|at .*\.ts/);
}

describe("authentication", () => {
  it("no key → 401 problem", async () => {
    await expectProblem(
      await post(t.app, "/v1/quotes", request(), { "Idempotency-Key": idemKey("a") }),
      "unauthorized",
      401,
    );
  });
  it("a wrong key → 401", async () => {
    const bad = `lr_test_abcdefgh_${"x".repeat(43)}`;
    await expectProblem(
      await post(t.app, "/v1/quotes", request(), {
        ...bearer(bad),
        "Idempotency-Key": idemKey("a"),
      }),
      "unauthorized",
      401,
    );
  });
  it("a key without the scope → 403", async () => {
    const k = await t.key("receipts:read");
    await expectProblem(
      await post(t.app, "/v1/quotes", request(), { ...bearer(k), "Idempotency-Key": idemKey("a") }),
      "forbidden_scope",
      403,
    );
  });
  it("a quote key cannot bind", async () => {
    const k = await t.key("quotes:write");
    await expectProblem(
      await post(
        t.app,
        "/v1/quotes/qt_x/bind",
        {},
        { ...bearer(k), "Idempotency-Key": idemKey("a") },
      ),
      "forbidden_scope",
      403,
    );
  });
});

describe("POST /v1/quotes", () => {
  it("needs an Idempotency-Key → 400", async () => {
    const k = await t.key("quotes:write");
    await expectProblem(
      await post(t.app, "/v1/quotes", request(), bearer(k)),
      "idempotency_key_missing",
      400,
    );
  });

  it("a bad body → 400 with the paths", async () => {
    const k = await t.key("quotes:write");
    const res = await post(
      t.app,
      "/v1/quotes",
      { resource: "x" },
      { ...bearer(k), "Idempotency-Key": idemKey("b") },
    );
    await expectProblem(res.clone(), "validation_failed", 400);
    expect(((await res.json()) as { errors: unknown[] }).errors.length).toBeGreaterThan(0);
  });

  it("returns a signed quote that the published JWKS verifies", async () => {
    const k = await t.key("quotes:write");
    const res = await post(t.app, "/v1/quotes", request(), {
      ...bearer(k),
      "Idempotency-Key": idemKey("c"),
    });
    expect(res.status).toBe(200);
    const body = QuoteResponse.parse(await res.json());
    expect(body.status).toBe("calculated");
    const jwksRes = await t.app.request("/.well-known/levyrail-jwks.json");
    expect(jwksRes.headers.get("Cache-Control")).toMatch(/max-age/);
    const v = await verifyQuote(body.quote ?? "", (await jwksRes.json()) as JSONWebKeySet, NOW);
    expect(v.ok).toBe(true);
  });

  it("the same key and body again → the same response, no second quote", async () => {
    const k = await t.key("quotes:write");
    const h = { ...bearer(k), "Idempotency-Key": idemKey("d") };
    const first = await (await post(t.app, "/v1/quotes", request(), h)).text();
    const again = await post(t.app, "/v1/quotes", request(), h);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(JSON.parse(await again.text())).toEqual(JSON.parse(first));
    expect(await t.db.select().from(taxQuotes)).toHaveLength(1);
  });

  it("the same key with another body → 422", async () => {
    const k = await t.key("quotes:write");
    const h = { ...bearer(k), "Idempotency-Key": idemKey("e") };
    await post(t.app, "/v1/quotes", request(), h);
    const other = request({ resource: "https://seller.example/other" });
    await expectProblem(await post(t.app, "/v1/quotes", other, h), "idempotency_key_reused", 422);
    expect(await t.db.select().from(taxQuotes)).toHaveLength(1);
  });

  it("a quote that cannot be calculated is 200 with its status and no quote", async () => {
    const k = await t.key("quotes:write");
    const r = request();
    r.options[0] = { ...must(r.options[0]), price_atomic: "1" };
    const res = await post(t.app, "/v1/quotes", r, {
      ...bearer(k),
      "Idempotency-Key": idemKey("f"),
    });
    expect(await res.json()).toEqual({
      status: "unsupported",
      quote: null,
      review_reasons: ["PAYABLE_NOT_WHOLE_ATOMIC_UNITS"],
    });
  });

  it("a body over the limit → 400, an unknown path → 404 problem", async () => {
    const k = await t.key("quotes:write");
    const big = JSON.stringify({ pad: "x".repeat(300_000) });
    await expectProblem(
      await post(t.app, "/v1/quotes", big, { ...bearer(k), "Idempotency-Key": idemKey("g") }),
      "validation_failed",
      400,
    );
    await expectProblem(await t.app.request("/nope"), "not_found", 404);
  });
});

describe("health and receipts", () => {
  it("/health", async () => {
    expect(await (await t.app.request("/health")).json()).toEqual({ status: "ok" });
  });
  it("an unknown receipt is 404", async () => {
    await expectProblem(
      await t.app.request("/v1/receipts/rcpt_00000000-0000-7000-8000-000000000000"),
      "not_found",
      404,
    );
  });
});
