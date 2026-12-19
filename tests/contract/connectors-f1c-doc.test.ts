// docs/integrations/connectors.md, section "Content writes" (F1c), pinned to the adapters in
// packages/connectors-verified: every example is accepted, every documented bound holds on both
// sides, every documented code is in the code's closed lists (and the reverse), and the two
// verification outcomes the doc spells out are what the judges answer. A change to either side
// that the other does not follow turns one of these red.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NOTION_CREATE_PAGE_ERROR_CODES,
  judgeNotionCreatedPage,
  notionCreatePageAdapter,
} from "../../packages/connectors-verified/src/notion-create-page.js";
import {
  CONNECTOR_READ_ERRORS,
  type ConnectorRead,
  type NotionCreatedPageObject,
  type NotionCreatedPageReadParams,
  type ShopifyContentObject,
  type ShopifyContentReadParams,
} from "../../packages/connectors-verified/src/port.js";
import {
  SHOPIFY_PUBLISH_ERROR_CODES,
  judgeShopifyContent,
  shopifyPublishArticleAdapter,
  shopifyPublishProductAdapter,
} from "../../packages/connectors-verified/src/shopify-publish-content.js";
import type { ConnectorReadEvidence } from "../../packages/contracts/src/api/index.js";

const root = (p: string) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const HEADING =
  "## Content writes: `notion.create_page`, `shopify.publish_product`, `shopify.publish_article`";

function section(): string {
  const doc = readFileSync(root("docs/integrations/connectors.md"), "utf8");
  const start = doc.indexOf(`\n${HEADING}\n`);
  if (start < 0) throw new Error(`heading not found: ${HEADING}`);
  const rest = doc.slice(start + HEADING.length + 2);
  const end = rest.search(/^#{1,2} /m);
  return end < 0 ? rest : rest.slice(0, end);
}
const SECTION = section();

/** The JSON examples of the section, parsed. */
const examples = [...SECTION.matchAll(/```json\n([\s\S]*?)```/g)].map(
  (m) => JSON.parse(m[1] ?? "") as { type: string; payload: Record<string, unknown> } & object,
);

/** Each Markdown table of the section, as field name → rule. */
const tables: Map<string, string>[] = SECTION.split(/\n\s*\n/)
  .filter((block) => block.trimStart().startsWith("|"))
  .map(
    (block) =>
      new Map(
        block
          .trim()
          .split("\n")
          .filter((l) => !/^\|[\s:|-]+\|$/.test(l))
          .slice(1) // the header
          .map((l) => {
            const [field = "", rule = ""] = l
              .slice(1, -1)
              .split("|")
              .map((c) => c.trim());
            return [field.replace(/`/g, ""), rule] as const;
          }),
      ),
  );
const notionTable = tables[0] ?? new Map<string, string>();
const shopifyTable = tables[1] ?? new Map<string, string>();

/** The `<min> to <max>` bound a rule states. */
function bound(rule: string | undefined): { min: number; max: number } {
  const m = /(\d+) to (\d+)/.exec(rule ?? "");
  if (m === null) throw new Error(`no "<min> to <max>" in rule: ${rule}`);
  return { min: Number(m[1]), max: Number(m[2]) };
}

const ADAPTERS = {
  "notion.create_page": notionCreatePageAdapter,
  "shopify.publish_product": shopifyPublishProductAdapter,
  "shopify.publish_article": shopifyPublishArticleAdapter,
} as const;
type Type = keyof typeof ADAPTERS;

/** `null` when the adapter accepts the payload, else the refusal code it throws. */
function refusal(type: Type, payload: Record<string, unknown>): string | null {
  try {
    ADAPTERS[type].prepare(payload as never);
    return null;
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code !== "string") throw e;
    return code;
  }
}

const notion = {
  parent: { database_id: "59833787-2cf9-4fdf-8782-e53db20768a5" },
  title: "Brief",
};
const article = {
  shop: "acme.myshopify.com",
  blog_id: "841564295",
  handle: "spring-sale",
  title: "Spring sale",
};
const product = { shop: "acme.myshopify.com", handle: "spring-sale", title: "Spring sale" };
const ACCOUNT = "0b9f6c4e-5d2a-4a6e-9c1f-2f6c7a8b9d10";
const props = (n: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`P${i}`, "x"]));

describe("the section's examples", () => {
  it("has one example per payload table, each a type of this section", () => {
    expect(examples.map((e) => e.type)).toEqual(["notion.create_page", "shopify.publish_article"]);
    expect(tables).toHaveLength(2);
  });
  it("each example is accepted by its adapter, as written, with the estimate the doc says (0)", () => {
    expect(examples).toHaveLength(2);
    expect(SECTION).toMatch(/The\s+estimate\s+is\s+`0`\./);
    for (const e of examples) {
      expect(Object.keys(ADAPTERS)).toContain(e.type);
      expect(refusal(e.type as Type, e.payload), e.type).toBeNull();
      expect((e as { estimate?: { amount_micros?: string } }).estimate?.amount_micros).toBe("0");
    }
  });
  it("the Shopify example is also a product once blog_id (article only) is taken out", () => {
    const shop = examples.find((e) => e.type === "shopify.publish_article");
    const rest = Object.fromEntries(
      Object.entries(shop?.payload ?? {}).filter(([k]) => k !== "blog_id"),
    );
    expect(refusal("shopify.publish_product", rest)).toBeNull();
    expect(refusal("shopify.publish_product", { ...rest, blog_id: "1" })).toBe("unknown_field");
  });
});

describe("notion.create_page: the field table is the payload", () => {
  it("names exactly the accepted fields; anything else is unknown_field", () => {
    expect([...notionTable.keys()]).toEqual(["parent", "title", "properties", "account"]);
    expect(
      refusal("notion.create_page", { ...notion, properties: { S: "x" }, account: ACCOUNT }),
    ).toBeNull();
    for (const extra of ["body", "content", "children", "icon", "page_id"])
      expect(refusal("notion.create_page", { ...notion, [extra]: "x" }), extra).toBe(
        "unknown_field",
      );
  });
  it("parent and title are required; properties and account are optional", () => {
    expect(notionTable.get("properties")).toMatch(/^Optional/);
    expect(notionTable.get("account")).toMatch(/^Optional/);
    expect(refusal("notion.create_page", { title: "t" })).toBe("missing_field");
    expect(refusal("notion.create_page", { parent: notion.parent })).toBe("missing_field");
  });
  it("parent: exactly one of page_id or database_id, a lower-case UUID with hyphens", () => {
    expect(notionTable.get("parent")).toContain("lower-case UUID with hyphens");
    const id = "59833787-2cf9-4fdf-8782-e53db20768a5";
    expect(refusal("notion.create_page", { ...notion, parent: { page_id: id } })).toBeNull();
    expect(refusal("notion.create_page", { ...notion, parent: { database_id: id } })).toBeNull();
    for (const parent of [
      { page_id: id, database_id: id },
      { page_id: id.toUpperCase() },
      { database_id: id.replace(/-/g, "") },
      { block_id: id },
      {},
      id,
      { page_id: `${id} ` },
    ])
      expect(refusal("notion.create_page", { ...notion, parent }), JSON.stringify(parent)).toBe(
        "invalid_parent",
      );
  });
  it("title: the documented length bound, a line break allowed, no other control character", () => {
    const { min, max } = bound(notionTable.get("title"));
    expect([min, max]).toEqual([1, 2000]);
    expect(notionTable.get("title")).toContain("a line break is allowed, no other control");
    expect(refusal("notion.create_page", { ...notion, title: "a".repeat(min) })).toBeNull();
    expect(refusal("notion.create_page", { ...notion, title: "a".repeat(max) })).toBeNull();
    expect(refusal("notion.create_page", { ...notion, title: "😀".repeat(max) })).toBeNull();
    expect(refusal("notion.create_page", { ...notion, title: "a\nb" })).toBeNull();
    for (const title of [
      "a".repeat(min - 1),
      "a".repeat(max + 1),
      "a\rb",
      "a\r\nb",
      "a\tb",
      "a\u0000b",
      "a\u001fb",
      "a\u007fb",
      "a\u0085b",
      "a\u009fb",
      42,
    ])
      expect(refusal("notion.create_page", { ...notion, title }), JSON.stringify(title)).toBe(
        "invalid_title",
      );
  });
  it("properties: if present, the documented count bound", () => {
    const { min, max } = bound(notionTable.get("properties"));
    expect([min, max]).toEqual([1, 49]);
    expect(refusal("notion.create_page", { ...notion, properties: props(min) })).toBeNull();
    expect(refusal("notion.create_page", { ...notion, properties: props(max) })).toBeNull();
    for (const properties of [props(min - 1), props(max + 1), [], "x", { S: { nested: 1 } }])
      expect(refusal("notion.create_page", { ...notion, properties })).toBe("invalid_properties");
  });
  it("account: a UUID", () => {
    for (const account of ["x", ACCOUNT.toUpperCase(), 1])
      expect(refusal("notion.create_page", { ...notion, account })).toBe("invalid_account");
  });
});

describe("shopify.publish_product / publish_article: the field table is the payload", () => {
  it("names exactly the accepted fields; blog_id is the article's only", () => {
    expect([...shopifyTable.keys()]).toEqual(["shop", "blog_id", "handle", "title", "account"]);
    expect(shopifyTable.get("blog_id")).toMatch(/^Article only/);
    expect(refusal("shopify.publish_article", { ...article, account: ACCOUNT })).toBeNull();
    expect(refusal("shopify.publish_product", { ...product, account: ACCOUNT })).toBeNull();
    for (const k of ["shop", "blog_id", "handle", "title"]) {
      const less = Object.fromEntries(Object.entries(article).filter(([f]) => f !== k));
      expect(refusal("shopify.publish_article", less), k).toBe("missing_field");
    }
    for (const t of ["shopify.publish_article", "shopify.publish_product"] as const)
      expect(refusal(t, { ...article, body_html: "<p>x</p>" })).toBe("unknown_field");
  });
  it("shop: exactly <name>.myshopify.com, lower case, no scheme, port or path", () => {
    expect(shopifyTable.get("shop")).toContain("Exactly `<name>.myshopify.com`");
    for (const shop of [
      "Acme.myshopify.com",
      "https://acme.myshopify.com",
      "acme.myshopify.com:443",
      "acme.myshopify.com/admin",
      "acme.example.com",
      "myshopify.com",
      "a.b.myshopify.com",
    ])
      for (const [t, p] of [
        ["shopify.publish_article", article],
        ["shopify.publish_product", product],
      ] as const)
        expect(refusal(t, { ...p, shop }), shop).toBe("invalid_shop");
  });
  it("blog_id: plain digits, no leading zero, a string", () => {
    expect(shopifyTable.get("blog_id")).toContain("Plain digits, no leading zero (a string)");
    expect(refusal("shopify.publish_article", { ...article, blog_id: "1" })).toBeNull();
    for (const blog_id of ["0", "0841564295", "84a", "", " 1", "-1", 841564295])
      expect(refusal("shopify.publish_article", { ...article, blog_id }), String(blog_id)).toBe(
        "invalid_blog",
      );
  });
  it("handle: the documented length bound of a-z, 0-9 and -, a letter or digit at each end", () => {
    const { min, max } = bound(shopifyTable.get("handle"));
    expect([min, max]).toEqual([1, 255]);
    expect(shopifyTable.get("handle")).toContain("starting and ending with a letter or digit");
    for (const handle of ["a".repeat(min), "a".repeat(max), `a${"-".repeat(max - 2)}9`, "0-a"])
      expect(refusal("shopify.publish_product", { ...product, handle }), handle).toBeNull();
    for (const handle of ["", "a".repeat(max + 1), "-a", "a-", "Spring", "a_b", "a b", "é"])
      expect(refusal("shopify.publish_product", { ...product, handle }), handle).toBe(
        "invalid_handle",
      );
  });
  it("title: the documented length bound, one line, no control character", () => {
    const { min, max } = bound(shopifyTable.get("title"));
    expect([min, max]).toEqual([1, 255]);
    expect(shopifyTable.get("title")).toContain("one line, no control character");
    for (const title of ["a".repeat(min), "a".repeat(max), "é".repeat(max), "😀".repeat(max)])
      expect(refusal("shopify.publish_article", { ...article, title })).toBeNull();
    for (const title of ["", "a".repeat(max + 1), "a\nb", "a\tb", "a\u0000b", "a\u0085b", 1])
      expect(refusal("shopify.publish_article", { ...article, title }), JSON.stringify(title)).toBe(
        "invalid_title",
      );
  });
  it("account: a UUID", () => {
    expect(refusal("shopify.publish_product", { ...product, account: "x" })).toBe(
      "invalid_account",
    );
  });
});

/** The backticked codes between two phrases of the section. */
function codesBetween(from: string, to: string): string[] {
  const start = SECTION.indexOf(from);
  const end = SECTION.indexOf(to, start);
  expect(start, from).toBeGreaterThanOrEqual(0);
  expect(end, to).toBeGreaterThan(start);
  return [...SECTION.slice(start + from.length, end).matchAll(/`([a-z_]+)`/g)].map(
    (m) => m[1] ?? "",
  );
}
/**
 * The receipt's closed lists of `connector_read` evidence (`error`, `failed`). The schema is not
 * exported as a value, so the lists are read from its source; the type below holds them too.
 */
function enumOf(key: "error" | "failed"): string[] {
  const src = readFileSync(root("packages/contracts/src/api/receipt.ts"), "utf8");
  const body = src.slice(src.indexOf("const ConnectorReadEvidence = z"));
  const m = new RegExp(`\\n    ${key}: z\\s*\\.enum\\(\\[([^\\]]*)\\]`).exec(body);
  if (m === null) throw new Error(`no ${key} enum in ConnectorReadEvidence`);
  return [...(m[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((x) => x[1] ?? "");
}
type ReceiptError = NonNullable<ConnectorReadEvidence["error"]>;
type ReceiptFailed = NonNullable<ConnectorReadEvidence["failed"]>;
const RECEIPT_ERRORS = enumOf("error");
const RECEIPT_FAILED = enumOf("failed");

/** The codes a judge's source can return: `unknown("…")` and `mismatch("…")`. */
function judgeCodes(file: string): { error: string[]; failed: string[] } {
  const src = readFileSync(root(`packages/connectors-verified/src/${file}`), "utf8");
  const body = src.slice(src.indexOf("export function judge"));
  const grab = (fn: string) =>
    [...body.matchAll(new RegExp(`\\b${fn}\\("([a-z_]+)"`, "g"))].map((m) => m[1] ?? "");
  return { error: grab("unknown"), failed: grab("mismatch") };
}
const JUDGES = [judgeCodes("notion-create-page.ts"), judgeCodes("shopify-publish-content.ts")];

describe("codes: the doc's lists and the code's closed lists", () => {
  it("the refusal list of the doc is exactly the adapters' payload error codes", () => {
    const documented = codesBetween("with one of:", "A `shop` that is not");
    expect(new Set(documented)).toEqual(
      new Set([...NOTION_CREATE_PAGE_ERROR_CODES, ...SHOPIFY_PUBLISH_ERROR_CODES]),
    );
  });
  it("each payload error code is one the adapter actually throws", () => {
    const thrown = new Set([
      refusal("notion.create_page", { ...notion, x: 1 }),
      refusal("notion.create_page", { title: "t" }),
      refusal("notion.create_page", { ...notion, parent: {} }),
      refusal("notion.create_page", { ...notion, title: "" }),
      refusal("notion.create_page", { ...notion, properties: {} }),
      refusal("notion.create_page", { ...notion, account: "x" }),
      refusal("shopify.publish_article", { ...article, shop: "x" }),
      refusal("shopify.publish_article", { ...article, blog_id: "0" }),
      refusal("shopify.publish_article", { ...article, handle: "-" }),
      refusal("shopify.publish_article", { ...article, title: "" }),
      refusal("shopify.publish_article", { ...article, account: "x" }),
    ]);
    for (const c of [...NOTION_CREATE_PAGE_ERROR_CODES, ...SHOPIFY_PUBLISH_ERROR_CODES])
      expect(thrown, c).toContain(c);
  });
  it("account_mismatch, named for a shop not yours, is a read error and a receipt error", () => {
    expect(SECTION).toContain("code `account_mismatch`");
    expect(CONNECTOR_READ_ERRORS).toContain("account_mismatch");
    expect(RECEIPT_ERRORS).toContain("account_mismatch");
  });
  it("every verification code the doc names is in the receipt's closed lists and reachable", () => {
    const documented = [...SECTION.matchAll(/\(`([a-z_]+)`[^)`]*\)/g)].map((m) => m[1] ?? "");
    expect(new Set(documented)).toEqual(
      new Set([
        "reported_missing",
        "item_not_found",
        "same_second_as_token",
        "not_published",
        "status",
        "scope_missing",
        "object_reused",
      ]),
    );
    const reachable = new Set([
      ...JUDGES.flatMap((j) => [...j.error, ...j.failed]),
      ...CONNECTOR_READ_ERRORS,
      // Not a judge's: one object verifies one action is enforced across actions in
      // packages/db/src/actions/connectors.ts (it rewrites the evidence to failed object_reused).
      "object_reused",
    ]);
    expect(documented.length).toBeGreaterThan(0);
    for (const c of documented) {
      expect([...RECEIPT_ERRORS, ...RECEIPT_FAILED], c).toContain(c);
      expect(reachable, c).toContain(c);
    }
  });
  it("every code these judges can return is in the receipt's closed lists", () => {
    for (const j of JUDGES) {
      expect(j.error.length).toBeGreaterThan(0);
      expect(j.failed.length).toBeGreaterThan(0);
      for (const c of j.error) expect(RECEIPT_ERRORS, c).toContain(c);
      for (const c of j.failed) expect(RECEIPT_FAILED, c).toContain(c);
    }
    for (const c of CONNECTOR_READ_ERRORS) expect(RECEIPT_ERRORS, c).toContain(c);
  });
});

const TOKEN = "2026-12-10T10:00:00Z";
const LATER = "2026-12-10T10:05:00Z";
const shopifyPlan = (kind: "product" | "article"): ShopifyContentReadParams => ({
  provider: "shopify",
  shop: "acme.myshopify.com",
  kind,
  blog_id: kind === "article" ? "841564295" : null,
  handle: "spring-sale",
  title: "Spring sale",
});
const shopifyObject = (o: Partial<ShopifyContentObject>): ShopifyContentObject => ({
  id: "632910392",
  handle: "spring-sale",
  title: "Spring sale",
  status: "active",
  blog_id: null,
  published_at: LATER,
  ...o,
});
const ok = <O>(objects: O[], reported: string | null = null): ConnectorRead<O> => ({
  result: "ok",
  context: { token_issued_at: TOKEN, reported_object_id: reported },
  objects,
  truncated: false,
});

describe("Shopify verification, as the doc states it", () => {
  it("published after the token, right title, an active product: pass", () => {
    const r = judgeShopifyContent(shopifyPlan("product"), ok([shopifyObject({})]));
    expect(r.result).toBe("pass");
  });
  it("no publication time: unknown (not_published), and no object id in the evidence", () => {
    // A scheduled publication (published_at after the read) is also `not_published` in the doc:
    // that rests on the port giving it as null (port.ts, ShopifyContentObject), not on the judge,
    // and is to be pinned with the worker's reads once they exist.
    expect(SECTION).toMatch(/is\s+`unknown`\s+\(`not_published`\)/);
    expect(SECTION).toMatch(
      /A\s+Shopify\s+object\s+that\s+is\s+not\s+yet\s+published\s+has\s+no\s+id/,
    );
    for (const kind of ["product", "article"] as const) {
      const r = judgeShopifyContent(
        shopifyPlan(kind),
        ok([
          shopifyObject({
            published_at: null,
            ...(kind === "article" ? { status: null, blog_id: "841564295" } : {}),
          }),
        ]),
      );
      expect(r.result, kind).toBe("unknown");
      expect(r.evidence.verdict).toBe("unknown");
      expect(r.evidence.error).toBe("not_published");
      expect(r.evidence.object_id).toBeNull();
    }
  });
  it("a product published but not active (draft, archived or unlisted): mismatch with failed status", () => {
    expect(SECTION).toMatch(
      /published\s+but\s+not\s+`active`\s+\(draft,\s+archived\s+or\s+unlisted\)\s+is\s+a\s+`mismatch`\s+\(`status`\)/,
    );
    for (const status of ["draft", "archived", "unlisted"]) {
      const r = judgeShopifyContent(shopifyPlan("product"), ok([shopifyObject({ status })]));
      expect(r.result, status).toBe("fail");
      expect(r.evidence.verdict).toBe("mismatch");
      expect(r.evidence.failed).toBe("status");
      expect(r.evidence.error).toBeNull();
    }
  });
  it("published in the token's second: unknown; earlier: mismatch even with the right title", () => {
    const same = judgeShopifyContent(
      shopifyPlan("product"),
      ok([shopifyObject({ published_at: "2026-12-10T10:00:00.900Z" })]),
    );
    expect(same.evidence.error).toBe("same_second_as_token");
    const before = judgeShopifyContent(
      shopifyPlan("product"),
      ok([shopifyObject({ published_at: "2026-12-10T09:59:59Z" })]),
    );
    expect(before.result).toBe("fail");
    expect(before.evidence.failed).toBe("object_older_than_token");
  });
  it("not found is unknown (item_not_found); a missing scope is unknown (scope_missing)", () => {
    expect(judgeShopifyContent(shopifyPlan("article"), ok([])).evidence.error).toBe(
      "item_not_found",
    );
    const r = judgeShopifyContent(shopifyPlan("article"), {
      result: "unavailable",
      code: "scope_missing",
    });
    expect(r.result).toBe("unknown");
    expect(r.evidence.error).toBe("scope_missing");
  });
  it("another title: mismatch (title)", () => {
    const r = judgeShopifyContent(
      shopifyPlan("product"),
      ok([shopifyObject({ title: "Summer sale" })]),
    );
    expect(r.result).toBe("fail");
    expect(r.evidence.verdict).toBe("mismatch");
    expect(r.evidence.failed).toBe("title");
  });
  it("not exactly one object with the handle (two): unknown (malformed), never a pass", () => {
    expect(SECTION).toMatch(/exactly\s+one\s+product\s+\(or\s+article\s+in\s+that\s+blog\)/);
    const r = judgeShopifyContent(
      shopifyPlan("product"),
      ok([shopifyObject({}), shopifyObject({ id: "632910393" })]),
    );
    expect(r.result).toBe("unknown");
    expect(r.evidence.error).toBe("malformed");
  });
  it("an article in another blog: mismatch (wrong_parent)", () => {
    const r = judgeShopifyContent(
      shopifyPlan("article"),
      ok([shopifyObject({ status: null, blog_id: "841564296" })]),
    );
    expect(r.result).toBe("fail");
    expect(r.evidence.verdict).toBe("mismatch");
    expect(r.evidence.failed).toBe("wrong_parent");
  });
  it("the evidence never holds the title or the handle", () => {
    const r = judgeShopifyContent(shopifyPlan("product"), ok([shopifyObject({})]));
    expect(JSON.stringify(r.evidence)).not.toMatch(/spring|Spring/);
  });
});

const PAGE = "6c8a1f6e-1b2c-4d3e-8f90-0a1b2c3d4e5f";
const notionPlan: NotionCreatedPageReadParams = {
  provider: "notion",
  parent: { kind: "database", id: "59833787-2cf9-4fdf-8782-e53db20768a5" },
  title: "Brief: spring campaign",
  properties: { Status: { kind: "string", value: "Draft" } },
};
const page = (o: Partial<NotionCreatedPageObject>): NotionCreatedPageObject => ({
  id: PAGE,
  parent: { kind: "database", id: "59833787-2cf9-4fdf-8782-e53db20768a5" },
  created_time: "2026-12-10T10:00:00.000Z",
  archived: false,
  in_trash: false,
  title: "Brief: spring campaign",
  properties: { Status: { kind: "string", value: "Draft" } },
  ...o,
});

describe("Notion verification, as the doc states it", () => {
  it("the example's page under its parent, in the token's minute: pass (Notion rounds)", () => {
    const r = judgeNotionCreatedPage(notionPlan, ok([page({})], PAGE));
    expect(r.result).toBe("pass");
    expect(r.evidence.properties_checked).toBe("2");
    expect(JSON.stringify(r.evidence)).not.toMatch(/Brief|Status|Draft/);
  });
  it("no reported id: unknown (reported_missing); not shared: unknown (item_not_found)", () => {
    expect(judgeNotionCreatedPage(notionPlan, ok([page({})], null)).evidence.error).toBe(
      "reported_missing",
    );
    expect(judgeNotionCreatedPage(notionPlan, ok([], PAGE)).evidence.error).toBe("item_not_found");
  });
  const mismatchOf = (o: Partial<NotionCreatedPageObject>) => {
    const r = judgeNotionCreatedPage(notionPlan, ok([page(o)], PAGE));
    expect(r.result).toBe("fail");
    expect(r.evidence.verdict).toBe("mismatch");
    return r.evidence.failed;
  };
  it("under another parent: mismatch (wrong_parent)", () => {
    expect(mismatchOf({ parent: { kind: "page", id: notionPlan.parent.id } })).toBe("wrong_parent");
    expect(
      mismatchOf({ parent: { kind: "database", id: "59833787-2cf9-4fdf-8782-e53db20768a6" } }),
    ).toBe("wrong_parent");
  });
  it("another title: mismatch (title)", () => {
    expect(mismatchOf({ title: "Brief: summer campaign" })).toBe("title");
  });
  it("other properties: mismatch (properties)", () => {
    expect(mismatchOf({ properties: { Status: { kind: "string", value: "Done" } } })).toBe(
      "properties",
    );
    expect(mismatchOf({ properties: {} })).toBe("properties");
  });
  it("created in a minute before the token's: mismatch (object_older_than_token)", () => {
    expect(SECTION).toMatch(
      /created\s+at\s+or\s+after\s+the\s+minute\s+your\s+token\s+was\s+issued/,
    );
    expect(mismatchOf({ created_time: "2026-12-10T09:59:00.000Z" })).toBe(
      "object_older_than_token",
    );
  });
  it("archived or in the trash: mismatch (status)", () => {
    for (const o of [{ archived: true }, { in_trash: true }]) {
      const r = judgeNotionCreatedPage(notionPlan, ok([page(o)], PAGE));
      expect(r.evidence.verdict).toBe("mismatch");
      expect(r.evidence.failed).toBe("status");
    }
  });
});

describe("the evidence enums hold the codes this section names", () => {
  it("at type level and in the parsed lists", () => {
    const errors = [
      "reported_missing",
      "item_not_found",
      "same_second_as_token",
      "not_published",
      "scope_missing",
      "account_mismatch",
    ] as const satisfies readonly ReceiptError[];
    const failed = ["status", "title", "object_reused"] as const satisfies readonly ReceiptFailed[];
    for (const c of errors) expect(RECEIPT_ERRORS, c).toContain(c);
    for (const c of failed) expect(RECEIPT_FAILED, c).toContain(c);
    expect(RECEIPT_ERRORS.length).toBeGreaterThan(10);
    expect(RECEIPT_FAILED.length).toBeGreaterThan(5);
  });
});
