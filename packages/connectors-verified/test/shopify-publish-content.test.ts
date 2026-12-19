// docs/debut/f1c-notion-shopify-content-spec.md (Draft) §1, §4, §8: `shopify.publish_product` and
// `shopify.publish_article`. Pure, over a fake Shopify; in no registry until D-c1 to D-c3.
import { AdapterPayloadError, actionSnapshot, canonicalPayload } from "@levyrail/actions-core";
import type { ConnectorReadEvidence } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_ERRORS,
  CONNECTOR_READ_PORT,
  judgeShopifyContent,
  shopifyPublishArticleAdapter as articles,
  shopifyPublishProductAdapter as products,
} from "../src/index.js";
import { type FakeContent, fakeShopifyContent } from "./support/fake-shopify-content.js";

const never = (): never => {
  throw new Error("expected a value");
};
const SHOP = "acme-store.myshopify.com";
const T0 = "2026-12-05T10:00:30.000Z";
const NOW = "2026-12-05T10:05:00.000Z";
const product = { shop: SHOP, handle: "winter-boots", title: "Winter boots" };
const article = { shop: SHOP, blog_id: "841564295", handle: "launch-notes", title: "Launch notes" };

type A = typeof products;
const prepare = (a: A, payload: unknown) => a.prepare(canonicalPayload(payload));
const refused = (a: A, payload: unknown): string => {
  try {
    prepare(a, payload);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
    throw e;
  }
  throw new Error("expected a refusal, but the payload was accepted");
};
const TYPE = new Map<A, string>([
  [products, "shopify.publish_product"],
  [articles, "shopify.publish_article"],
]);
const snap = (a: A, payload: unknown) => {
  const p = prepare(a, payload);
  return actionSnapshot({
    action_type: TYPE.get(a) ?? never(),
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-06T00:00:00Z",
  }).snapshot;
};
const plan = (a: A, payload: unknown) =>
  (a.verification_plan(snap(a, payload))[0] ?? never()).params;

const LIVE_PRODUCT: FakeContent = {
  shop: SHOP,
  kind: "product",
  id: "632910392",
  handle: "winter-boots",
  title: "Winter boots",
  status: "active",
  blog_id: null,
  published_at: "2026-12-05T10:01:00.000Z",
};
const LIVE_ARTICLE: FakeContent = {
  shop: SHOP,
  kind: "article",
  id: "134645308",
  handle: "launch-notes",
  title: "Launch notes",
  status: null,
  blog_id: "841564295",
  published_at: "2026-12-05T10:02:00.000Z",
};

const judge = async (
  a: A,
  payload: unknown,
  items: FakeContent[],
  mode: "ok" | "unavailable" | "truncated" | "twice" = "ok",
  shop = SHOP,
) => {
  const f = fakeShopifyContent(items, { shop, now: NOW });
  f.state.mode = mode;
  const params = plan(a, payload) as never;
  const read = await f.port({ token_issued_at: T0, reported_object_id: null })({
    provider: "shopify",
    operation: "content",
    params,
    action_id: "a1",
  });
  return { j: judgeShopifyContent(params, read), calls: f.calls };
};

describe("prepare", () => {
  it("accepts each payload, names its schema and the shop as host", () => {
    expect(prepare(products, product)).toEqual({
      payload_schema: "levyrail.shopify_publish_product.v1",
      payload: product,
      target: { host: SHOP, url: `https://${SHOP}/admin/api` },
    });
    expect(prepare(articles, article).payload_schema).toBe("levyrail.shopify_publish_article.v1");
  });
  it("refuses with a code of the closed list, at the path", () => {
    expect(refused(products, { ...product, body_html: "<p>" })).toBe("unknown_field $.body_html");
    expect(refused(products, { ...product, blog_id: "1" })).toBe("unknown_field $.blog_id");
    expect(refused(articles, { ...product })).toBe("missing_field $.blog_id");
    for (const shop of [
      "acme.com",
      "ACME.myshopify.com",
      "https://acme.myshopify.com",
      "acme.myshopify.com.evil.io",
    ])
      expect(refused(products, { ...product, shop })).toBe("invalid_shop $.shop");
    for (const blog_id of ["0", "12a", "-1"])
      expect(refused(articles, { ...article, blog_id })).toBe("invalid_blog $.blog_id");
    for (const handle of ["", "Winter-Boots", "winter boots", "-boots", "boots-", "bötts"])
      expect(refused(products, { ...product, handle })).toBe("invalid_handle $.handle");
    for (const title of ["", "a\nb", "x".repeat(256)])
      expect(refused(products, { ...product, title })).toBe("invalid_title $.title");
    expect(refused(products, { ...product, account: "acct" })).toBe("invalid_account $.account");
  });
});

describe("verification", () => {
  it("a product: active, the title, published after the token → pass, by a GET in its shop only", async () => {
    const { j, calls } = await judge(products, product, [LIVE_PRODUCT]);
    expect(j.result).toBe("pass");
    expect(j.evidence).toMatchObject({
      object_id: "632910392@2026-12-05T10:01:00.000Z",
      object_status: "active",
      created_at: "2026-12-05T10:01:00.000Z",
    });
    expect(calls).toEqual([
      { method: "GET", host: SHOP, path: "/admin/api/2025-10/products.json?handle=winter-boots" },
    ]);
  });
  it("an article in its blog → pass; in another blog of the shop → not found", async () => {
    expect((await judge(articles, article, [LIVE_ARTICLE])).j.result).toBe("pass");
    const other = { ...LIVE_ARTICLE, blog_id: "999" };
    expect((await judge(articles, article, [other])).j.evidence.error).toBe("item_not_found");
  });

  it("live before the token, then edited by a person: never verified (F1c §4.3)", async () => {
    // a person's edit moves updated_at only; the proof is published_at, which stays before the token
    const before = { ...LIVE_PRODUCT, published_at: "2026-12-04T09:00:00.000Z" };
    const { j } = await judge(products, product, [before]);
    expect(j).toMatchObject({ result: "fail", evidence: { failed: "object_older_than_token" } });
  });

  it("an unlisted product is not live: a mismatch on its status, not a broken answer (F1c §4.5)", async () => {
    // Shopify's `unlisted` is a real product status (the reverse's read accepts it); only `active` is live
    const { j } = await judge(products, product, [{ ...LIVE_PRODUCT, status: "unlisted" }]);
    expect(j).toMatchObject({
      result: "fail",
      evidence: { failed: "status", object_status: "unlisted" },
    });
  });

  it("each failing check is a mismatch with its code", async () => {
    const cases: [A, unknown, FakeContent, string][] = [
      [products, product, { ...LIVE_PRODUCT, title: "Winter Boots" }, "title"],
      [products, product, { ...LIVE_PRODUCT, status: "draft" }, "status"],
      [products, product, { ...LIVE_PRODUCT, status: "archived" }, "status"],
      [articles, article, { ...LIVE_ARTICLE, title: "Launch" }, "title"],
      // published before the token: the stronger verdict wins over a wrong title or status
      [
        products,
        product,
        { ...LIVE_PRODUCT, title: "Other", published_at: "2026-12-04T09:00:00.000Z" },
        "object_older_than_token",
      ],
    ];
    for (const [a, payload, item, failed] of cases) {
      const { j } = await judge(a, payload, [item]);
      expect(j.result).toBe("fail");
      expect(j.evidence).toMatchObject({ verdict: "mismatch", failed, error: null });
    }
  });

  it("no answer, not yet live or too close to the token is unknown, never a fail", async () => {
    const cases: [A, unknown, FakeContent[], Parameters<typeof judge>[3], string][] = [
      [products, product, [], "ok", "item_not_found"],
      [products, product, [LIVE_PRODUCT], "unavailable", "provider_unavailable"],
      [products, product, [LIVE_PRODUCT], "truncated", "read_truncated"],
      [products, product, [LIVE_PRODUCT], "twice", "malformed"],
      [products, product, [{ ...LIVE_PRODUCT, published_at: null }], "ok", "not_published"],
      // a draft the agent never published: not live, so unknown (it may still be published)
      [
        products,
        product,
        [{ ...LIVE_PRODUCT, status: "draft", published_at: null }],
        "ok",
        "not_published",
      ],
      [
        articles,
        article,
        [{ ...LIVE_ARTICLE, title: "x", published_at: null }],
        "ok",
        "not_published",
      ],
      [products, product, [{ ...LIVE_PRODUCT, status: "Active" }], "ok", "malformed"],
      [products, product, [{ ...LIVE_PRODUCT, status: "on sale" }], "ok", "malformed"],
      // scheduled for later than the read: the port gives it as not published
      [
        products,
        product,
        [{ ...LIVE_PRODUCT, published_at: "2026-12-06T00:00:00.000Z" }],
        "ok",
        "not_published",
      ],
      [articles, article, [{ ...LIVE_ARTICLE, published_at: null }], "ok", "not_published"],
      [
        products,
        product,
        [{ ...LIVE_PRODUCT, published_at: "2026-12-05T10:00:30.900Z" }],
        "ok",
        "same_second_as_token",
      ],
      [products, product, [{ ...LIVE_PRODUCT, id: "abc" }], "ok", "malformed"],
      [products, product, [{ ...LIVE_PRODUCT, published_at: "soon" }], "ok", "malformed"],
      [articles, article, [{ ...LIVE_ARTICLE, status: "active" }], "ok", "malformed"],
    ];
    for (const [a, payload, items, mode, error] of cases) {
      const { j } = await judge(a, payload, items, mode);
      expect(j.result).toBe("unknown");
      expect(j.evidence).toMatchObject({ verdict: "unknown", error, failed: null });
    }
  });

  it("every mismatch and pass names an object id, as the receipt contract requires", async () => {
    const items: [A, unknown, FakeContent][] = [
      [products, product, LIVE_PRODUCT],
      [products, product, { ...LIVE_PRODUCT, status: "draft" }],
      [products, product, { ...LIVE_PRODUCT, title: "x" }],
      [articles, article, { ...LIVE_ARTICLE, published_at: "2026-12-04T09:00:00.000Z" }],
    ];
    for (const [a, payload, item] of items) {
      const { j } = await judge(a, payload, [item]);
      expect(j.result).not.toBe("unknown");
      expect(j.evidence.object_id).toMatch(/^[0-9]+@/);
    }
  });

  it("an article the port returns from another blog is wrong_parent (judge level)", () => {
    const params = plan(articles, article);
    const read = {
      result: "ok",
      context: { token_issued_at: T0, reported_object_id: null },
      objects: [{ ...LIVE_ARTICLE, blog_id: "999" }].map((i) => ({
        id: i.id,
        handle: i.handle,
        title: i.title,
        status: i.status,
        blog_id: i.blog_id,
        published_at: i.published_at,
      })),
      truncated: false,
    } as const;
    expect(judgeShopifyContent(params, read).evidence).toMatchObject({ failed: "wrong_parent" });
  });

  it("another account's shop: the port sends nothing (the account binds the shop, F1 §5)", async () => {
    const { j, calls } = await judge(
      products,
      product,
      [LIVE_PRODUCT],
      "ok",
      "other-org.myshopify.com",
    );
    expect(j.evidence.error).toBe("account_mismatch");
    expect(calls).toEqual([]);
  });

  it("a plan of another adapter or a broken plan is invalid_plan", () => {
    const read = {
      result: "ok",
      context: { token_issued_at: T0, reported_object_id: null },
      objects: [],
      truncated: false,
    } as const;
    const good = plan(products, product) as Record<string, unknown>;
    for (const bad of [
      null,
      {},
      { ...good, kind: "page" },
      { ...good, blog_id: "1" },
      { ...good, shop: "x.com" },
    ])
      expect(judgeShopifyContent(bad, read).evidence.error).toBe("invalid_plan");
  });

  it("the evidence holds no title or handle (F1c §8.3)", async () => {
    const canary = "canary-7d1f";
    const payload = { shop: SHOP, handle: canary, title: canary };
    for (const item of [
      { ...LIVE_PRODUCT, handle: canary, title: canary },
      { ...LIVE_PRODUCT, handle: canary, title: "other" },
    ]) {
      const { j } = await judge(products, payload, [item]);
      expect(JSON.stringify(j.evidence)).not.toContain(canary);
    }
  });
});

describe("an unreadable token time (hard rule 6, C4 on #1034)", () => {
  it("is unknown / invalid_plan, never a pass", async () => {
    for (const issued of ["not-a-time", "", "2026-13-45T99:99:99Z"]) {
      const f = fakeShopifyContent([LIVE_PRODUCT], { shop: SHOP, now: NOW });
      const params = plan(products, product) as never;
      const read = await f.port({ token_issued_at: issued, reported_object_id: null })({
        provider: "shopify",
        operation: "content",
        params,
        action_id: "a1",
      });
      const j = judgeShopifyContent(params, read);
      expect(j.result).toBe("unknown");
      expect(j.evidence).toMatchObject({ verdict: "unknown", error: "invalid_plan" });
    }
  });
});

describe("an account without the type's scope (F1c §5, D-c1)", () => {
  it("is unknown / scope_missing, never a pass or a fail, and the receipt contract takes the code", () => {
    // the port reads the account's granted scopes; a type it lacks is a read it cannot make
    expect(CONNECTOR_READ_ERRORS).toContain("scope_missing");
    const code: NonNullable<ConnectorReadEvidence["error"]> = "scope_missing";
    for (const [a, payload] of [
      [products, product],
      [articles, article],
    ] as const) {
      const params = plan(a, payload) as never;
      const j = judgeShopifyContent(params, { result: "unavailable", code });
      expect(j.result).toBe("unknown");
      expect(j.evidence).toMatchObject({
        verdict: "unknown",
        error: "scope_missing",
        failed: null,
      });
    }
  });
});

describe("observe_result (leaving UNKNOWN)", () => {
  it("present on a pass, not_seen on a mismatch, inconclusive without a port", async () => {
    const ctx = (ports: Record<string, unknown>) => ({
      org_id: "org-a",
      action_id: "a1",
      snapshot: snap(products, product),
      credential_ref: null,
      ports,
    });
    const port = (items: FakeContent[]) => ({
      [CONNECTOR_READ_PORT]: fakeShopifyContent(items, { shop: SHOP, now: NOW }).port({
        token_issued_at: T0,
        reported_object_id: null,
      }),
    });
    const observe = async (c: ReturnType<typeof ctx>) =>
      (await products.observe_result?.(c)) ?? never();
    expect(await observe(ctx(port([LIVE_PRODUCT])))).toMatchObject({
      kind: "present",
      external_action_id: "632910392@2026-12-05T10:01:00.000Z",
    });
    expect((await observe(ctx(port([{ ...LIVE_PRODUCT, status: "draft" }])))).kind).toBe(
      "not_seen",
    );
    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
  });
});
