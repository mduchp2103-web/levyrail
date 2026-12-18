// ADR-020 §3.2, §6 item 4: `shopify.unpublish_product` and `shopify.unpublish_article`, the
// reverses of the F1c publish types. Pure: the port's `content_state` read is faked here as the
// worker will give it (one object by id, or none on a 404).
import {
  AdapterPayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  createRegistry,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_PORT,
  type ConnectorRead,
  SHOPIFY_UNPUBLISH_ERROR_CODES,
  type ShopifyContentStateObject,
  type ShopifyContentStateReadRequest,
  judgeShopifyContent,
  judgeShopifyUnpublished as judge,
  shopifyPublishProductAdapter,
  shopifyUnpublishArticleAdapter as articleAdapter,
  shopifyUnpublishProductAdapter as productAdapter,
} from "../src/index.js";

const never = (): never => {
  throw new Error("expected a value");
};

const SHOP = "a-shop.myshopify.com";
const ACCT = "abcdef01-1111-4111-8111-111111111111";
const PRODUCT = { shop: SHOP, product_id: "7001" };
const ARTICLE = { shop: SHOP, blog_id: "55", article_id: "9001" };

const refused = (adapter: typeof productAdapter, payload: unknown): string => {
  try {
    adapter.prepare(canonicalPayload(payload));
  } catch (e) {
    if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
    throw e;
  }
  throw new Error("expected a refusal, but the payload was accepted");
};

describe("prepare", () => {
  it("accepts a product and an article, with an optional account, and names schema and target", () => {
    expect(productAdapter.prepare(canonicalPayload(PRODUCT))).toEqual({
      payload_schema: "levyrail.shopify_unpublish_product.v1",
      payload: PRODUCT,
      target: { host: SHOP, url: `https://${SHOP}/admin/api` },
    });
    expect(articleAdapter.prepare(canonicalPayload({ ...ARTICLE, account: ACCT }))).toEqual({
      payload_schema: "levyrail.shopify_unpublish_article.v1",
      payload: { ...ARTICLE, account: ACCT },
      target: { host: SHOP, url: `https://${SHOP}/admin/api` },
    });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused(productAdapter, { ...PRODUCT, extra: 1 })).toBe("unknown_field $.extra");
    expect(refused(productAdapter, { ...PRODUCT, handle: "h" })).toBe("unknown_field $.handle");
    expect(refused(productAdapter, { ...PRODUCT, blog_id: "55" })).toBe("unknown_field $.blog_id");
    expect(refused(articleAdapter, { ...ARTICLE, product_id: "1" })).toBe(
      "unknown_field $.product_id",
    );
    expect(refused(productAdapter, { shop: SHOP })).toBe("missing_field $.product_id");
    expect(refused(productAdapter, { product_id: "7001" })).toBe("missing_field $.shop");
    expect(refused(articleAdapter, { shop: SHOP, article_id: "9001" })).toBe(
      "missing_field $.blog_id",
    );
    expect(refused(articleAdapter, { shop: SHOP, blog_id: "55" })).toBe(
      "missing_field $.article_id",
    );
    for (const bad of ["a-shop.com", "A-SHOP.myshopify.com", "x.myshopify.com.evil.com", 5])
      expect(refused(productAdapter, { ...PRODUCT, shop: bad }), String(bad)).toBe(
        "invalid_shop $.shop",
      );
    for (const bad of ["0", "07", "-1", "1.5", "a1", "1".repeat(21), 7001, ""])
      expect(refused(productAdapter, { ...PRODUCT, product_id: bad }), String(bad)).toBe(
        "invalid_product $.product_id",
      );
    for (const bad of ["0", "x", 9001])
      expect(refused(articleAdapter, { ...ARTICLE, article_id: bad }), String(bad)).toBe(
        "invalid_article $.article_id",
      );
    for (const bad of ["0", "x", 55])
      expect(refused(articleAdapter, { ...ARTICLE, blog_id: bad }), String(bad)).toBe(
        "invalid_blog $.blog_id",
      );
    for (const bad of ["acct_1", "ABCDEF01-1111-4111-8111-111111111111", 5])
      expect(refused(productAdapter, { ...PRODUCT, account: bad }), String(bad)).toBe(
        "invalid_account $.account",
      );
  });

  it("its closed list is exactly the codes it raises", () => {
    expect([...SHOPIFY_UNPUBLISH_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_article",
        "invalid_blog",
        "invalid_product",
        "invalid_shop",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });

  it("the estimate is a declared 0: nothing is spent", () => {
    const known = (amount_micros: string) =>
      ({ state: "known", amount_micros, currency: "USD", basis: "customer_estimate" }) as const;
    const prepared = productAdapter.prepare(canonicalPayload(PRODUCT));
    expect(productAdapter.estimate(prepared, known("0"))).toEqual(known("0"));
    for (const [declared, code] of [
      [known("1"), "invalid_estimate"],
      [null, "estimate_required"],
    ] as const) {
      try {
        productAdapter.estimate(prepared, declared);
        throw new Error(`expected ${code}`);
      } catch (e) {
        expect((e as SnapshotError).code).toBe(code);
      }
    }
  });
});

const snap = (adapter: typeof productAdapter, type: string, payload: unknown) => {
  const p = adapter.prepare(canonicalPayload(payload));
  return actionSnapshot({
    action_type: type,
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-20T00:00:00Z",
  }).snapshot;
};
const productSnap = () => snap(productAdapter, "shopify.unpublish_product", PRODUCT);
const articleSnap = () => snap(articleAdapter, "shopify.unpublish_article", ARTICLE);
const productPlan = () => (productAdapter.verification_plan(productSnap())[0] ?? never()).params;
const articlePlan = () => (articleAdapter.verification_plan(articleSnap())[0] ?? never()).params;

describe("plan and registry", () => {
  it("both are undo-only (A1): the registry names them so, and still resolves them", () => {
    const reg = createRegistry([shopifyPublishProductAdapter, productAdapter, articleAdapter]);
    expect(reg.undoOnly("shopify.unpublish_product")).toBe(true);
    expect(reg.undoOnly("shopify.unpublish_article")).toBe(true);
    expect(reg.undoOnly("shopify.publish_product")).toBe(false);
    expect(reg.resolve("shopify.unpublish_product", "delegated")).toBe(productAdapter);
    expect(reg.resolve("shopify.unpublish_article", "delegated")).toBe(articleAdapter);
  });

  it("reads the payload's object by id, and the article's blog", () => {
    expect(productAdapter.verification_plan(productSnap())).toEqual([
      {
        check: "connector_read",
        params: { provider: "shopify", shop: SHOP, kind: "product", blog_id: null, id: "7001" },
      },
    ]);
    expect(articlePlan()).toEqual({
      provider: "shopify",
      shop: SHOP,
      kind: "article",
      blog_id: "55",
      id: "9001",
    });
    // each adapter plans only its own schema
    expect(productAdapter.verification_plan(articleSnap())).toEqual([]);
    expect(articleAdapter.verification_plan(productSnap())).toEqual([]);
  });

  it("are delegated-only adapters of their own types", () => {
    const reg = createRegistry([shopifyPublishProductAdapter, productAdapter, articleAdapter]);
    expect(reg.resolve("shopify.unpublish_product", "delegated")).toBe(productAdapter);
    expect(reg.resolve("shopify.unpublish_article", "delegated")).toBe(articleAdapter);
    expect(reg.resolve("shopify.unpublish_product", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    for (const a of [productAdapter, articleAdapter])
      expect(a.capabilities).toEqual({
        execute: false,
        observe: true,
        verify: true,
        report_cost: false,
      });
  });
});

const T0 = "2026-12-18T10:00:40.000Z"; // the undo's token
const DRAFT: ShopifyContentStateObject = {
  id: "7001",
  blog_id: null,
  status: "draft",
  published_at: null,
  unpublished_at: "2026-12-18T10:00:41Z",
};
const HIDDEN: ShopifyContentStateObject = {
  id: "9001",
  blog_id: "55",
  status: null,
  published_at: null,
  unpublished_at: "2026-12-18T10:00:41Z",
};
const answer = (
  objects: readonly unknown[],
  issued: unknown = T0,
  truncated = false,
): ConnectorRead<ShopifyContentStateObject> => ({
  result: "ok",
  context: { token_issued_at: issued as string, reported_object_id: null },
  objects: objects as ShopifyContentStateObject[],
  truncated,
});

describe("what a read proves (ADR-020 §3.2)", () => {
  it("passes for the payload's product, draft and unpublished, changed after the token", () => {
    const r = judge(productPlan(), answer([DRAFT]));
    expect(r.result).toBe("pass");
    expect(r.evidence).toEqual({
      provider: "shopify",
      verdict: "pass",
      // the provider's object: the database keys an undo's evidence as `<object_id>#undo`
      object_id: "7001@2026-12-18T10:00:41.000Z",
      object_status: "draft",
      last_edited_time: "2026-12-18T10:00:41.000Z",
      failed: null,
      error: null,
    });
  });

  it("passes for the payload's article in its blog, unpublished, changed after the token", () => {
    const r = judge(articlePlan(), answer([HIDDEN]));
    expect(r.result).toBe("pass");
    expect(r.evidence).toMatchObject({
      object_id: "9001@2026-12-18T10:00:41.000Z",
      object_status: "hidden",
    });
  });

  it("a time with the shop's offset is judged as its instant and stored in UTC, one spelling", () => {
    // 05:00:41-05:00 is 10:00:41Z: after the token's second
    const r = judge(
      productPlan(),
      answer([{ ...DRAFT, unpublished_at: "2026-12-18T05:00:41-05:00" }]),
    );
    expect(r.result).toBe("pass");
    expect(r.evidence).toMatchObject({
      object_id: "7001@2026-12-18T10:00:41.000Z",
      last_edited_time: "2026-12-18T10:00:41.000Z",
    });
    // 05:00:39-05:00 is before the token
    const before = judge(
      productPlan(),
      answer([{ ...DRAFT, unpublished_at: "2026-12-18T05:00:39-05:00" }]),
    );
    expect(before.evidence).toMatchObject({ failed: "object_older_than_token" });
  });

  it("the time is by the second: the token's second is unknown, an earlier one a mismatch", () => {
    const same = judge(
      productPlan(),
      answer([{ ...DRAFT, unpublished_at: "2026-12-18T10:00:40Z" }]),
    );
    expect(same.result).toBe("unknown");
    expect(same.evidence).toMatchObject({ verdict: "unknown", error: "same_second_as_token" });
    const before = judge(
      productPlan(),
      answer([{ ...DRAFT, unpublished_at: "2026-12-18T10:00:39Z" }]),
    );
    expect(before.result).toBe("fail");
    expect(before.evidence).toMatchObject({
      verdict: "mismatch",
      failed: "object_older_than_token",
    });
    // hidden long before the undo: proves nothing about it
    const old = judge(
      articlePlan(),
      answer([{ ...HIDDEN, unpublished_at: "2026-12-01T08:00:00Z" }]),
    );
    expect(old.evidence).toMatchObject({ failed: "object_older_than_token" });
  });

  it("no unpublish event is unknown no_unpublish_event: a state without its time proves nothing (A2)", () => {
    for (const [plan, o] of [
      [productPlan(), { ...DRAFT, unpublished_at: null }],
      [articlePlan(), { ...HIDDEN, unpublished_at: null }],
    ] as const) {
      const r = judge(plan, answer([o]));
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({
        verdict: "unknown",
        error: "no_unpublish_event",
        object_id: o.id,
        last_edited_time: null,
      });
    }
  });

  it("hidden by a person before the token: its event is older, whatever changed since (A2)", () => {
    // `updated_at` would have moved with a later inventory sync; the event's time does not
    const r = judge(productPlan(), answer([{ ...DRAFT, unpublished_at: "2026-12-18T09:00:00Z" }]));
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({ verdict: "mismatch", failed: "object_older_than_token" });
  });

  it("still published, or a product not draft, is a mismatch on status", () => {
    const cases: [unknown, ShopifyContentStateObject, string][] = [
      [productPlan(), { ...DRAFT, status: "active" }, "active product"],
      [productPlan(), { ...DRAFT, status: "archived" }, "archived product"],
      [productPlan(), { ...DRAFT, status: "unlisted" }, "unlisted product"],
      [productPlan(), { ...DRAFT, published_at: "2026-12-18T10:00:41Z" }, "draft but published_at"],
      [articlePlan(), { ...HIDDEN, published_at: "2026-12-18T10:00:41Z" }, "article published"],
      // a scheduled publication is not unpublished
      [articlePlan(), { ...HIDDEN, published_at: "2027-01-01T00:00:00Z" }, "article scheduled"],
    ];
    for (const [plan, o, why] of cases) {
      const r = judge(plan, answer([o]));
      expect(r.result, why).toBe("fail");
      expect(r.evidence, why).toMatchObject({ verdict: "mismatch", failed: "status", error: null });
    }
  });

  it("another object or another blog in the answer is a mismatch", () => {
    expect(judge(productPlan(), answer([{ ...DRAFT, id: "7002" }])).evidence).toMatchObject({
      verdict: "mismatch",
      failed: "wrong_parent",
    });
    expect(judge(articlePlan(), answer([{ ...HIDDEN, id: "9002" }])).evidence).toMatchObject({
      verdict: "mismatch",
      failed: "wrong_parent",
    });
    // the wrong object is named before its time is judged
    expect(
      judge(
        productPlan(),
        answer([{ ...DRAFT, id: "7002", unpublished_at: "2026-12-01T00:00:00Z" }]),
      ).evidence,
    ).toMatchObject({ failed: "wrong_parent" });
    expect(judge(articlePlan(), answer([{ ...HIDDEN, blog_id: "56" }])).evidence).toMatchObject({
      verdict: "mismatch",
      failed: "wrong_parent",
    });
  });

  it("no answer is unknown, never a fail", () => {
    for (const code of ["no_credential", "provider_unavailable", "read_failed"] as const) {
      const r = judge(productPlan(), { result: "unavailable", code });
      expect(r.result, code).toBe("unknown");
      expect(r.evidence, code).toMatchObject({ verdict: "unknown", error: code, object_id: null });
    }
    expect(judge(productPlan(), answer([DRAFT], T0, true)).evidence).toMatchObject({
      error: "read_truncated",
    });
    expect(judge(productPlan(), answer([])).evidence).toMatchObject({
      verdict: "unknown",
      error: "item_not_found",
    });
  });

  it("a mismatch with no unpublish event names the object by its bare id, never null", () => {
    // the agent never unpublished: still active and published, and Shopify lists no event
    const live = {
      ...DRAFT,
      status: "active",
      published_at: "2026-12-01T09:00:00Z",
      unpublished_at: null,
    };
    const r = judge(productPlan(), answer([live]));
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({ verdict: "mismatch", failed: "status", object_id: "7001" });
    const other = judge(productPlan(), answer([{ ...live, id: "7002" }]));
    expect(other.evidence).toMatchObject({ failed: "wrong_parent", object_id: "7002" });
    const silent = judge(productPlan(), answer([{ ...DRAFT, unpublished_at: null }]));
    expect(silent.evidence).toMatchObject({ error: "no_unpublish_event", object_id: "7001" });
    // a pass key always holds the event time, so it never equals a bare id
    expect(judge(productPlan(), answer([DRAFT])).evidence.object_id).toContain("@");
  });

  it("a malformed answer is unknown, never a verdict", () => {
    const cases: [unknown, unknown, string][] = [
      [productPlan(), [DRAFT, DRAFT], "two objects"],
      [productPlan(), [{ ...DRAFT, id: 7001 }], "id a number"],
      [productPlan(), [{ ...DRAFT, id: "07001" }], "id with a leading zero"],
      [productPlan(), [{ ...DRAFT, unpublished_at: "2026" }], "unpublished_at not RFC 3339"],
      [productPlan(), [{ ...DRAFT, published_at: 5 }], "published_at a number"],
      [productPlan(), [{ ...DRAFT, status: null }], "product without status"],
      [productPlan(), [{ ...DRAFT, status: "ACTIVE" }], "status not Shopify's"],
      [productPlan(), [{ ...DRAFT, status: "" }], "empty status"],
      [productPlan(), [{ ...DRAFT, blog_id: "55" }], "product with a blog"],
      [articlePlan(), [{ ...HIDDEN, status: "draft" }], "article with a status"],
      [articlePlan(), [{ ...HIDDEN, blog_id: null }], "article without a blog"],
      [productPlan(), [null], "a null object"],
      // a time whose UTC form leaves years 0001 to 9999 has no RFC 3339 spelling for the key
      [productPlan(), [{ ...DRAFT, unpublished_at: "9999-12-31T23:59:59-23:00" }], "year 10000"],
      [productPlan(), [{ ...DRAFT, unpublished_at: "0000-01-01T00:00:00+01:00" }], "year -1"],
      [productPlan(), [{ ...DRAFT, published_at: "0000-06-01T00:00:00Z" }], "year 0"],
    ];
    for (const [plan, objects, why] of cases) {
      const r = judge(plan, answer(objects as unknown[]));
      expect(r.result, why).toBe("unknown");
      expect(r.evidence, why).toMatchObject({
        verdict: "unknown",
        error: "malformed",
        object_id: null,
      });
    }
  });

  it("an unreadable token time is unknown invalid_plan (#1053)", () => {
    for (const bad of ["not a time", 2026, [T0], "2026"]) {
      const r = judge(productPlan(), answer([DRAFT], bad));
      expect(r.result, JSON.stringify(bad)).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error: "invalid_plan" });
    }
  });

  it("a plan that is not this read's concludes nothing; the forward judge refuses this one", () => {
    const forward = (
      shopifyPublishProductAdapter.verification_plan(
        actionSnapshot({
          action_type: "shopify.publish_product",
          execution_mode: "delegated",
          org_id: "org-a",
          agent_id: "agent-a",
          ...(() => {
            const p = shopifyPublishProductAdapter.prepare(
              canonicalPayload({ shop: SHOP, handle: "h", title: "T" }),
            );
            return { payload_schema: p.payload_schema, payload: p.payload, target: p.target };
          })(),
          estimate: {
            state: "known",
            amount_micros: "0",
            currency: "USD",
            basis: "customer_estimate",
          },
          expires_at: "2026-12-20T00:00:00Z",
        }).snapshot,
      )[0] ?? never()
    ).params;
    for (const bad of [
      forward,
      null,
      { provider: "stripe" },
      { ...(productPlan() as object), id: "0" },
      { ...(productPlan() as object), blog_id: "55" },
      { ...(articlePlan() as object), blog_id: null },
      { ...(productPlan() as object), shop: "a-shop.com" },
    ]) {
      const r = judge(bad, answer([DRAFT]));
      expect(r.result, JSON.stringify(bad)).toBe("unknown");
      expect(r.evidence).toMatchObject({ error: "invalid_plan" });
    }
    expect(judgeShopifyContent(productPlan(), answer([DRAFT]) as never).evidence).toMatchObject({
      verdict: "unknown",
      error: "invalid_plan",
    });
  });
});

describe("observe_result (leaving UNKNOWN)", () => {
  const ctx = (ports: Record<string, unknown>) => ({
    org_id: "org-a",
    action_id: "u1",
    snapshot: productSnap(),
    credential_ref: null,
    ports,
  });
  const observe = async (c: Parameters<NonNullable<typeof productAdapter.observe_result>>[0]) =>
    (await productAdapter.observe_result?.(c)) ?? never();
  const port = (reply: ConnectorRead<ShopifyContentStateObject>) => {
    const calls: ShopifyContentStateReadRequest[] = [];
    const fn = (req: ShopifyContentStateReadRequest) => {
      calls.push(req);
      return Promise.resolve(reply);
    };
    return { calls, ports: { [CONNECTOR_READ_PORT]: fn } };
  };

  it("asks the port for content_state by id, and maps the verdict", async () => {
    const ok = port(answer([DRAFT]));
    expect(await observe(ctx(ok.ports))).toMatchObject({
      kind: "present",
      external_action_id: "7001@2026-12-18T10:00:41.000Z",
    });
    expect(ok.calls).toEqual([
      {
        provider: "shopify",
        operation: "content_state",
        params: { provider: "shopify", shop: SHOP, kind: "product", blog_id: null, id: "7001" },
        action_id: "u1",
      },
    ]);
    expect((await observe(ctx(port(answer([{ ...DRAFT, status: "active" }])).ports))).kind).toBe(
      "not_seen",
    );
    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
    expect(
      await observe(ctx(port({ result: "unavailable", code: "provider_unavailable" }).ports)),
    ).toEqual({
      kind: "inconclusive",
      code: "provider_unavailable",
    });
    expect(await observe({ ...ctx(port(answer([DRAFT])).ports), snapshot: articleSnap() })).toEqual(
      { kind: "inconclusive", code: "no_plan" },
    );
    const same = port(answer([{ ...DRAFT, unpublished_at: "2026-12-18T10:00:40Z" }]));
    expect(await observe(ctx(same.ports))).toEqual({
      kind: "inconclusive",
      code: "same_second_as_token",
    });
    // the article adapter asks for its blog and id
    const art = port(answer([HIDDEN]));
    expect(
      await articleAdapter.observe_result?.({ ...ctx(art.ports), snapshot: articleSnap() }),
    ).toMatchObject({ kind: "present", external_action_id: "9001@2026-12-18T10:00:41.000Z" });
    expect(art.calls[0]?.params).toEqual({
      provider: "shopify",
      shop: SHOP,
      kind: "article",
      blog_id: "55",
      id: "9001",
    });
  });
});
