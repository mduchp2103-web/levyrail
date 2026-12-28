// Hard rule 6: a plan or an answer that is not of the promised shape is `unknown`, never a pass and
// never a mismatch. One field is broken at a time; everything else would pass.
import { describe, expect, it } from "vitest";
import {
  judgeNotionCreatedPage,
  judgeNotionPage,
  judgeShopifyContent,
  judgeShopifyRefund,
} from "../src/index.js";
import { length, parseTime } from "../src/common.js";

type Json = Record<string, unknown>;
type Judge = (params: unknown, read: never) => { result: string; evidence: unknown };
interface Case {
  readonly judge: Judge;
  readonly plan: Json;
  readonly object: Json;
  readonly reported: string | null;
  /** One broken field each: the plan's give `invalid_plan`, the answer's `malformed`. */
  readonly brokenPlan: readonly Json[];
  readonly brokenAnswer: readonly Json[];
}

const PAGE = "1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9";
const PARENT = "59833787-2cf9-4fdf-8782-e53db20768a5";
const TOKEN = "2026-12-05T10:00:30.000Z";
const LATER = "2026-12-05T10:02:00.000Z";
const text = (value: unknown, kind: unknown = "string") => ({ Status: { kind, value } });
const BROKEN_PROPERTIES = [
  { properties: undefined },
  { properties: null },
  { properties: "Status" },
  { properties: { Status: null } },
  { properties: text("Done", "date") },
  { properties: text(1, "number") },
];

const CASES: Record<string, Case> = {
  "notion.create_page": {
    judge: judgeNotionCreatedPage,
    plan: {
      provider: "notion",
      parent: { kind: "page", id: PARENT },
      title: "Brief",
      properties: text("Done"),
    },
    object: {
      id: PAGE,
      parent: { kind: "page", id: PARENT },
      created_time: LATER,
      archived: false,
      in_trash: false,
      title: "Brief",
      properties: text("Done"),
    },
    reported: PAGE,
    brokenPlan: [
      { provider: "shopify" },
      { parent: undefined },
      { parent: { kind: "workspace", id: PARENT } },
      { parent: { kind: "page", id: 7 } },
      { parent: { kind: "page", id: "not-an-id" } },
      { title: undefined },
      ...BROKEN_PROPERTIES,
    ],
    brokenAnswer: [
      { id: "not-an-id" },
      { id: PAGE.toUpperCase() },
      { parent: undefined },
      { parent: { kind: "workspace", id: PARENT } },
      { parent: { kind: "page", id: "not-an-id" } },
      { created_time: "yesterday" },
      { archived: undefined },
      { in_trash: undefined },
      { title: undefined },
      ...BROKEN_PROPERTIES,
    ],
  },
  "notion.update_page": {
    judge: judgeNotionPage,
    plan: { provider: "notion", page: { id: PAGE }, properties: text("Done") },
    object: { id: PAGE, last_edited_time: LATER, archived: false, properties: text("Done") },
    reported: null,
    brokenPlan: [
      { provider: "shopify" },
      { page: undefined },
      { page: { id: 7 } },
      { properties: {} },
      ...BROKEN_PROPERTIES,
    ],
    brokenAnswer: [{ last_edited_time: "yesterday" }],
  },
  "shopify.publish_product": {
    judge: judgeShopifyContent,
    plan: {
      provider: "shopify",
      shop: "acme.myshopify.com",
      kind: "product",
      blog_id: null,
      handle: "boots",
      title: "Boots",
    },
    object: {
      id: "11",
      handle: "boots",
      title: "Boots",
      status: "active",
      blog_id: null,
      published_at: LATER,
    },
    reported: null,
    brokenPlan: [
      { provider: "notion" },
      { shop: undefined },
      { shop: "example.com" },
      { kind: "page" },
      { blog_id: "5" },
      { handle: undefined },
      { handle: "Not a handle" },
      { title: undefined },
    ],
    brokenAnswer: [
      { id: undefined },
      { id: "gid://shopify/Product/11" },
      { handle: undefined },
      // Asked for one handle, answered with another: never this action's product.
      { handle: "other-boots" },
      { title: undefined },
      { status: undefined },
      { status: "live" },
      { blog_id: "5" },
      { published_at: undefined },
      { published_at: "yesterday" },
    ],
  },
  "shopify.publish_article": {
    judge: judgeShopifyContent,
    plan: {
      provider: "shopify",
      shop: "acme.myshopify.com",
      kind: "article",
      blog_id: "5",
      handle: "notes",
      title: "Notes",
    },
    object: {
      id: "12",
      handle: "notes",
      title: "Notes",
      status: null,
      blog_id: "5",
      published_at: LATER,
    },
    reported: null,
    brokenPlan: [{ blog_id: null }, { blog_id: 5 }, { blog_id: "news" }],
    brokenAnswer: [
      { handle: "other-notes" },
      { status: "active" },
      { blog_id: null },
      { blog_id: 5 },
      { blog_id: "news" },
      { published_at: "yesterday" },
    ],
  },
  "shopify.refund_order": {
    judge: judgeShopifyRefund,
    plan: {
      provider: "shopify",
      shop: "acme.myshopify.com",
      order: { id: "21" },
      amount_minor: "1000",
      currency: "EUR",
    },
    object: {
      id: "31",
      order_id: "21",
      amount_minor: "1000",
      currency: "EUR",
      status: "success",
      created_at: LATER,
    },
    reported: "31",
    brokenPlan: [
      { provider: "stripe" },
      { order: undefined },
      { order: { id: 21 } },
      { amount_minor: 1000 },
      { currency: undefined },
    ],
    brokenAnswer: [{ created_at: "yesterday" }],
  },
};

describe.each(Object.entries(CASES))("%s", (_type, c) => {
  const run = (plan: unknown, object: Json) =>
    c.judge(plan, {
      result: "ok",
      truncated: false,
      context: { token_issued_at: TOKEN, reported_object_id: c.reported },
      objects: [object],
    } as never);

  it("passes as it stands, so each case below fails for its one broken field", () => {
    expect(run(c.plan, c.object)).toMatchObject({ result: "pass" });
  });

  it.each([null, "a plan", ...c.brokenPlan])("plan broken by %o is unknown: invalid_plan", (b) => {
    const plan = b !== null && typeof b === "object" ? { ...c.plan, ...b } : b;
    expect(run(plan, c.object)).toMatchObject({
      result: "unknown",
      evidence: { error: "invalid_plan" },
    });
  });

  it.each(c.brokenAnswer)("answer broken by %o is unknown: malformed", (b) => {
    expect(run(c.plan, { ...c.object, ...b })).toMatchObject({
      result: "unknown",
      evidence: { error: "malformed" },
    });
  });
});

describe("a value of the right text and another kind", () => {
  it.each([
    ["notion.create_page", CASES["notion.create_page"]],
    ["notion.update_page", CASES["notion.update_page"]],
  ] as const)("%s: the text 5 is not the number 5", (_type, c) => {
    if (c === undefined) throw new Error("no such case");
    const read = {
      result: "ok",
      truncated: false,
      context: { token_issued_at: TOKEN, reported_object_id: c.reported },
      objects: [{ ...c.object, properties: text("5") }],
    } as never;
    expect(c.judge({ ...c.plan, properties: text("5") }, read)).toMatchObject({ result: "pass" });
    expect(c.judge({ ...c.plan, properties: text("5", "number") }, read)).toMatchObject({
      result: "fail",
      evidence: { failed: "properties" },
    });
  });
});

describe("the edges of a time and of a length", () => {
  it("the last day of each month, and the last second of a day, are times", () => {
    const last = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    for (const [i, day] of last.entries()) {
      const month = String(i + 1).padStart(2, "0");
      expect(parseTime(`2026-${month}-${String(day)}T23:59:59Z`), month).toBe(
        Date.UTC(2026, i, day, 23, 59, 59),
      );
      expect(parseTime(`2026-${month}-${String(day + 1)}T00:00:00Z`), month).toBeNaN();
    }
    expect(parseTime("2026-01-02T00:00:00+23:59")).toBe(Date.UTC(2026, 0, 1, 0, 1));
  });

  it("a character outside the basic plane counts once, the last one inside it too", () => {
    expect([length("a\u{ffff}b"), length("a\u{10000}b"), length("\u{1f600}")]).toEqual([3, 3, 1]);
  });
});

describe("shopify.refund_order: a refund nobody reported", () => {
  const c = CASES["shopify.refund_order"];
  const error = (over: Json) =>
    judgeShopifyRefund(c?.plan, {
      result: "ok",
      truncated: false,
      context: { token_issued_at: TOKEN, reported_object_id: null },
      objects: [{ ...c?.object, created_at: TOKEN, ...over }],
    } as never);

  it("names the token's own second only for the refund that would match", () => {
    expect(error({})).toMatchObject({
      result: "unknown",
      evidence: { error: "same_second_as_token", matched_by: null },
    });
    for (const over of [
      { order_id: "22" },
      { status: "pending" },
      { currency: "USD" },
      { amount_minor: "999" },
      { created_at: "2026-12-05T10:00:29.000Z" },
    ])
      expect(error(over), JSON.stringify(over)).toMatchObject({
        result: "unknown",
        evidence: { error: null },
      });
  });

  it("keeps no text that is not a time as the refund's time", () => {
    const read = {
      result: "ok",
      truncated: false,
      context: { token_issued_at: TOKEN, reported_object_id: "31" },
      objects: [{ ...c?.object, created_at: "yesterday" }],
    } as never;
    expect(judgeShopifyRefund(c?.plan, read)).toMatchObject({
      evidence: { error: "malformed", created_at: null },
    });
  });
});
