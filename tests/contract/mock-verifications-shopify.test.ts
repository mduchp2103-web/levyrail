// ADR-032, spec §4.20: the mock's `POST /v1/verifications` for the Shopify types of decision A
// (8004992070), as C1 declared them in #1949. A separate file: mock-verifications.test.ts is a
// merged test (rule 9).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "./mock/server.js";

const AGENT = mockKey("agent", 1);
const NOW = new Date("2026-12-23T12:00:00.000Z");
const SINCE = "2026-12-23T11:59:00.000Z";

let mock: MockLevyrail;
let url: string;
let n = 0;
beforeAll(async () => {
  mock = new MockLevyrail({ now: () => NOW, dailyVerifications: 1000 });
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const verify = async (
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`${url}/v1/verifications`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${AGENT}`,
      "content-type": "application/json",
      "idempotency-key": `"s-${String((n += 1))}"`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

describe("the mock's Shopify types (decision A)", () => {
  it("knows the Shopify types of decision A: a product and an article by key, a refund by id", async () => {
    const product = {
      type: "shopify.publish_product",
      expected: { shop: "s.myshopify.com", handle: "tee", title: "Tee" },
      since: SINCE,
    };
    const article = {
      type: "shopify.publish_article",
      expected: { shop: "s.myshopify.com", blog_id: "7", handle: "launch", title: "Launch" },
      since: SINCE,
    };
    for (const body of [product, article]) {
      const r = await verify(body);
      expect([r.status, r.body.matched_by, r.body.object_id]).toEqual([201, "search", null]);
      expect((await verify({ ...body, object: { id: "1" } })).body.code).toBe(
        "object_not_accepted",
      );
    }
    const refund = { type: "shopify.refund_order", expected: { order_id: "5" }, since: SINCE };
    expect((await verify(refund)).body.code).toBe("object_required");
    const gid = await verify({ ...refund, object: { id: "gid://shopify/Refund/901" } });
    expect([gid.status, gid.body.code, gid.body.detail]).toEqual([
      422,
      "invalid_payload",
      "object_id_malformed",
    ]);
    for (const bad of ["0", "007"])
      expect((await verify({ ...refund, object: { id: bad } })).body.detail).toBe(
        "object_id_malformed",
      );
    const r = await verify({ ...refund, object: { id: "901" } });
    expect([r.status, r.body.matched_by, r.body.object_id]).toEqual([201, "reported", "901"]);
  });

  it("reads an article by <blog_id>/<handle>: the same handle in two blogs is two objects", async () => {
    const article = (blog_id: string, handle: string) => ({
      type: "shopify.publish_article",
      expected: { shop: "s.myshopify.com", blog_id, handle, title: "News" },
      since: SINCE,
    });
    const keyless = await verify({ ...article("7", "x"), expected: { handle: "x" } });
    expect([keyless.body.code, keyless.body.detail]).toEqual(["invalid_payload", "missing_field"]);
    expect((await verify(article("7", "missing-post"))).body.verdict).toBe("NOT_FOUND");
    const first = await verify(article("7", "news"));
    const other = await verify(article("8", "news"));
    const again = await verify(article("7", "news"));
    expect([first.body.verdict, other.body.verdict]).toEqual(["VERIFIED", "VERIFIED"]);
    expect(other.body.duplicate_of).toBeNull();
    expect(again.body.duplicate_of).toBe(first.body.verification_id);
  });
});
