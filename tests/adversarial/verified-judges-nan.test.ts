// Pattern 26 (docs/escapes/mau-26-so-sanh-thoi-gian-nan.md): a time comparison where one side
// parses to NaN fails open. Every judge of packages/connectors-verified is swept with times that
// are not RFC 3339 strings, on the read's side and on the token's side: none may ever pass
// (hard rule 6: unreadable evidence is UNKNOWN, never VERIFIED).
import { describe, expect, it } from "vitest";
import {
  gmailSendMessageAdapter,
  judgeNotionCreatedPage,
  judgeNotionPage,
  judgeRefunds,
  judgeSearchConsoleSitemap,
  judgeShopifyContent,
  judgeShopifyRefund,
  judgeSlackMessage,
  judgeStripeRefund,
  judgeWebflowItem,
  type ConnectorCheckRead,
  type ConnectorRead,
} from "../../packages/connectors-verified/src/index.js";

const T0 = "2026-12-09T12:00:00.000Z";
const AFTER = "2026-12-09T12:05:00.000Z";
const DOWNLOADED = "2026-12-09T12:10:00.000Z";
const MISSING = Symbol("missing");

/** Read-side times: the stamp the provider object carries. */
const BAD_OBJECT_TIMES: readonly [string, unknown][] = [
  ["unparseable string", "not a time"],
  ["empty string", ""],
  ["the string NaN", "NaN"],
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["null", null],
  ["missing field", MISSING],
  ["object", {}],
  ["object with a time inside", { at: AFTER }],
  ["empty array", []],
  ["array holding a later time", [AFTER]],
  ["number (a year after the token)", 2027],
  ["number (epoch ms after the token)", Date.parse(AFTER)],
  ["beyond the last Date (+275760…001Z)", "+275760-09-13T00:00:00.001Z"],
  ["far past (1970)", "1970-01-01T00:00:00.000Z"],
  ["first Date (-271821)", "-271821-04-20T00:00:00.000Z"],
];

/** Token-side times: Levyrail's own record of when the execution token was issued. */
const BAD_TOKEN_TIMES: readonly [string, unknown][] = [
  ["unparseable string", "not a time"],
  ["empty string", ""],
  ["the string NaN", "NaN"],
  ["NaN", Number.NaN],
  ["null", null],
  ["missing field", MISSING],
  ["object", {}],
  ["empty array", []],
  ["beyond the last Date (+275760…001Z)", "+275760-09-13T00:00:00.001Z"],
  ["far future (9999)", "9999-12-31T23:59:59.999Z"],
  ["last Date (+275760)", "+275760-09-13T00:00:00.000Z"],
];

const withField = (o: object, field: string, v: unknown): never => {
  const rest = Object.entries(o).filter(([k]) => k !== field);
  return Object.fromEntries(v === MISSING ? rest : [...rest, [field, v]]) as never;
};

const okRead = (
  token: unknown,
  objects: unknown[],
  reported: string | null,
): ConnectorRead<never> =>
  ({
    result: "ok",
    context: withField({ reported_object_id: reported }, "token_issued_at", token),
    objects,
    truncated: false,
  }) as never;

interface Case {
  readonly name: string;
  /** The read-side time field(s) of the object. */
  readonly fields: readonly string[];
  /** `reported` is the id the agent reported, or null for a search (where the judge has one). */
  readonly reportModes: readonly (string | null)[];
  readonly object: Record<string, unknown>;
  readonly judge: (read: ConnectorRead<never>) => ConnectorCheckRead;
}

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const HASH = "a".repeat(64);
const field = { kind: "string", value: "Done" } as const;

const CASES: readonly Case[] = [
  {
    name: "judgeRefunds (judge.ts)",
    fields: ["created_at"],
    reportModes: ["re_1", null],
    object: { id: "re_1", parent: "pay_1", amount_minor: "100", currency: "USD", status: "ok" },
    judge: (r) =>
      judgeRefunds(
        { provider: "x", parent: "pay_1", amount_minor: "100", currency: "USD", success: "ok" },
        r,
      ),
  },
  {
    name: "judgeStripeRefund",
    fields: ["created_at"],
    reportModes: ["re_1", null],
    object: {
      id: "re_1",
      payment_intent: null,
      charge: "ch_1",
      amount_minor: "100",
      currency: "USD",
      status: "succeeded",
    },
    judge: (r) =>
      judgeStripeRefund(
        {
          provider: "stripe",
          payment: { kind: "charge", id: "ch_1" },
          amount_minor: "100",
          currency: "USD",
        },
        r,
      ),
  },
  {
    name: "judgeShopifyRefund",
    fields: ["created_at"],
    reportModes: ["r_1", null],
    object: {
      id: "r_1",
      order_id: "1001",
      amount_minor: "100",
      currency: "USD",
      status: "success",
    },
    judge: (r) =>
      judgeShopifyRefund(
        {
          provider: "shopify",
          shop: "shop-a.myshopify.com",
          order: { id: "1001" },
          amount_minor: "100",
          currency: "USD",
        },
        r,
      ),
  },
  {
    name: "judgeSlackMessage",
    fields: ["posted_at"],
    reportModes: ["C0123456789:1", null],
    object: { id: "C0123456789:1", channel: "C0123456789", text_sha256: HASH },
    judge: (r) =>
      judgeSlackMessage({ provider: "slack", channel: "C0123456789", text_sha256: HASH }, r),
  },
  {
    name: "judgeWebflowItem",
    fields: ["last_published"],
    reportModes: [null],
    object: { id: "item_1", is_draft: false, is_archived: false, fields: { name: field } },
    judge: (r) =>
      judgeWebflowItem(
        {
          provider: "webflow",
          collection: { id: "col_1" },
          item: { id: "item_1" },
          fields: { name: field },
        },
        r,
      ),
  },
  {
    name: "judgeSearchConsoleSitemap",
    fields: ["last_submitted", "last_downloaded"],
    reportModes: [null],
    object: {
      path: "https://www.example.com/sitemap.xml",
      last_downloaded: DOWNLOADED,
      is_pending: false,
      errors: "0",
      warnings: "0",
    },
    judge: (r) =>
      judgeSearchConsoleSitemap(
        {
          provider: "search_console",
          site: { url: "sc-domain:example.com" },
          feedpath: "https://www.example.com/sitemap.xml",
        },
        r,
      ),
  },
  {
    name: "judgeNotionPage (update)",
    fields: ["last_edited_time"],
    reportModes: [null],
    object: { id: UUID, archived: false, properties: { Status: field } },
    judge: (r) =>
      judgeNotionPage({ provider: "notion", page: { id: UUID }, properties: { Status: field } }, r),
  },
  {
    name: "judgeNotionCreatedPage",
    fields: ["created_time"],
    reportModes: [UUID],
    object: {
      id: UUID,
      parent: { kind: "page", id: UUID },
      archived: false,
      in_trash: false,
      title: "Weekly notes",
      properties: { Status: field },
    },
    judge: (r) =>
      judgeNotionCreatedPage(
        {
          provider: "notion",
          parent: { kind: "page", id: UUID },
          title: "Weekly notes",
          properties: { Status: field },
        },
        r,
      ),
  },
  {
    name: "judgeShopifyContent",
    fields: ["published_at"],
    reportModes: [null],
    object: { id: "1001", handle: "spring-sale", title: "Spring", status: "active", blog_id: null },
    judge: (r) =>
      judgeShopifyContent(
        {
          provider: "shopify",
          shop: "shop-a.myshopify.com",
          kind: "product",
          blog_id: null,
          handle: "spring-sale",
          title: "Spring",
        },
        r,
      ),
  },
];

/** The good stamp of each read-side field: the object was written after the token. */
const goodTime = (f: string) => (f === "last_downloaded" ? DOWNLOADED : AFTER);
const goodObject = (c: Case): Record<string, unknown> =>
  Object.fromEntries([
    ...Object.entries(c.object),
    ...c.fields.map((f): [string, unknown] => [f, goodTime(f)]),
  ]);

describe.each(CASES)("$name never passes on a time that is not one", (c) => {
  it.each(c.reportModes)("baseline: the same read with good times passes (reported %s)", (rep) => {
    expect(c.judge(okRead(T0, [goodObject(c)], rep)).result).toBe("pass");
  });

  const objectCases = c.fields.flatMap((f) =>
    c.reportModes.flatMap((rep) =>
      BAD_OBJECT_TIMES.map(([label, v]) => [f, rep, label, v] as const),
    ),
  );
  it.each(objectCases)("read field %s (reported %s): %s", (f, rep, _label, v) => {
    const verdict = c.judge(okRead(T0, [withField(goodObject(c), f, v)], rep));
    expect(verdict.result).not.toBe("pass");
    expect(verdict.evidence.verdict).not.toBe("pass");
  });

  const tokenCases = c.reportModes.flatMap((rep) =>
    BAD_TOKEN_TIMES.map(([label, v]) => [rep, label, v] as const),
  );
  it.each(tokenCases)("token_issued_at (reported %s): %s", (rep, _label, v) => {
    const verdict = c.judge(okRead(v, [goodObject(c)], rep));
    expect(verdict.result).not.toBe("pass");
    expect(verdict.evidence.verdict).not.toBe("pass");
  });
});

it("gmail.send_message has no judge: no plan and no verify capability, so it is never VERIFIED", () => {
  expect(gmailSendMessageAdapter.capabilities.verify).toBe(false);
  expect(gmailSendMessageAdapter.capabilities.observe).toBe(false);
  expect(gmailSendMessageAdapter.verification_plan({} as never)).toEqual([]);
});
