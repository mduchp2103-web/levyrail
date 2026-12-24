// Spec §4.20: the mock checks a Shopify type found by key as the adapter's `prepare` does
// (packages/connectors-verified/src/shopify-publish-content.ts): `shop`, `handle` and `title`, and
// for an article `blog_id`, are required, and a missing one is `422 invalid_payload`, detail
// `missing_field` (C4's nit on #2081, 8025070065). A test tested against the mock never sends a
// body production refuses.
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
      "idempotency-key": `"r-${String((n += 1))}"`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

const FULL: Record<string, Record<string, string>> = {
  "shopify.publish_product": { shop: "s.myshopify.com", handle: "tee", title: "Tee" },
  "shopify.publish_article": {
    shop: "s.myshopify.com",
    blog_id: "7",
    handle: "launch",
    title: "Launch",
  },
};

describe("the mock requires what the Shopify adapter requires", () => {
  const cases = Object.entries(FULL).flatMap(([type, expected]) =>
    Object.keys(expected).map((field) => [type, field] as const),
  );
  it.each(cases)("%s without %s is 422 invalid_payload, missing_field", async (type, field) => {
    const expected = Object.fromEntries(
      Object.entries(FULL[type] ?? {}).filter(([k]) => k !== field),
    );
    const r = await verify({ type, expected, since: SINCE });
    expect([r.status, r.body.code, r.body.detail]).toEqual([
      422,
      "invalid_payload",
      "missing_field",
    ]);
  });

  it.each(Object.keys(FULL))(
    "%s with an unknown field is 422 invalid_payload, unknown_field",
    async (type) => {
      const r = await verify({
        type,
        expected: { ...FULL[type], body_html: "<p>x</p>" },
        since: SINCE,
      });
      expect([r.status, r.body.code, r.body.detail]).toEqual([
        422,
        "invalid_payload",
        "unknown_field",
      ]);
    },
  );

  it("checks the payload before the object rule, as the route runs prepare first", async () => {
    const noTitle = Object.fromEntries(
      Object.entries(FULL["shopify.publish_product"] ?? {}).filter(([k]) => k !== "title"),
    );
    const r = await verify({
      type: "shopify.publish_product",
      expected: noTitle,
      object: { id: "1" },
      since: SINCE,
    });
    expect([r.status, r.body.code, r.body.detail]).toEqual([
      422,
      "invalid_payload",
      "missing_field",
    ]);
  });

  it.each(Object.keys(FULL))("%s with every field is accepted", async (type) => {
    const r = await verify({ type, expected: FULL[type], since: SINCE });
    expect(r.status).toBe(201);
  });
});
