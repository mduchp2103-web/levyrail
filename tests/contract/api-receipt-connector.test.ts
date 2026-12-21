// F1 (docs/debut/f1-connectors-spec.md §6): the receipt of a verified connector action. The plan
// of a connector action is its one `connector_read`; the evidence is ids, statuses, amounts and
// times (never a name, a value, a text or a hash); `VERIFIED` rests on a passing read of THIS
// provider. Whole valid receipts, then one change per rule.
import {
  blueskyPublishPostAdapter,
  discordPostMessageAdapter,
  gmailSendMessageAdapter,
  mailchimpCreateCampaignAdapter,
  notionArchivePageAdapter,
  notionCreatePageAdapter,
  notionUpdatePageAdapter,
  searchConsoleSubmitSitemapAdapter,
  shopifyPublishArticleAdapter,
  shopifyPublishProductAdapter,
  shopifyUnpublishArticleAdapter,
  shopifyUnpublishProductAdapter,
  shopifyRefundAdapter,
  slackDeleteMessageAdapter,
  slackPostMessageAdapter,
  teamsPostMessageAdapter,
  stripeRefundAdapter,
  webflowPublishItemAdapter,
  woocommerceCreateProductAdapter,
  woocommerceRefundOrderAdapter,
} from "../../packages/connectors-verified/src/index.js";
import {
  ActionReceiptV1,
  CONNECTOR_TYPE_PROVIDER,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ACTION = "01900000-0000-7000-8000-0000000000aa";
const ID = "01900000-0000-7000-8000-000000000001";
const ID2 = "01900000-0000-7000-8000-000000000002";
const T = "2026-12-10T10:00:00Z";
const T2 = "2026-12-10T10:10:00Z";
const H = "a".repeat(64);

const event = (seq: number, axis: string, from: string, to: string, source: string) => ({
  seq,
  axis,
  from,
  to,
  actor: { kind: source === "approval" ? "user" : "system", id: source === "approval" ? ID : null },
  source,
  reason: null,
  occurred_at: T,
});
const money = (micros: string, basis: string) => ({
  state: "known",
  amount_micros: micros,
  basis,
});
const na = (note: string) => ({ state: "not_applicable", note });
/** A connector action costs Levyrail nothing (F1 §2a): the hold is a declared 0. */
const cost = {
  currency: "USD",
  lines: [
    {
      kind: "action",
      operation_id: ID,
      cost_status: "METERED",
      amount: money("0", "customer_reported"),
      estimated: money("0", "customer_estimate"),
      reserved: na("settled"),
      metered: money("0", "customer_reported"),
      reconciled: na("no_billing_source"),
    },
  ],
  total: { state: "known", amount_micros: "0" },
};

const TYPES = {
  "stripe.refund": ["stripe", "api.stripe.com", "https://api.stripe.com/v1/refunds"],
  "shopify.refund_order": ["shopify", "shop.myshopify.com", "https://shop.myshopify.com/admin"],
  "notion.update_page": ["notion", "api.notion.com", "https://api.notion.com/v1/pages"],
  "slack.post_message": ["slack", "slack.com", "https://slack.com/api/chat.postMessage"],
  "gmail.send_message": ["gmail", "gmail.googleapis.com", "https://gmail.googleapis.com/gmail/v1"],
  "webflow.publish_item": ["webflow", "api.webflow.com", "https://api.webflow.com/v2/collections"],
  "search_console.submit_sitemap": [
    "search_console",
    "searchconsole.googleapis.com",
    "https://searchconsole.googleapis.com/webmasters/v3/sites",
  ],
} as const;
type ConnectorType = keyof typeof TYPES;

const snapshot = (type: string, host: string, url: string) => ({
  schema: "levyrail.action.v1",
  hash: H,
  content: {
    schema: "levyrail.action.v1",
    action_type: type,
    execution_mode: "delegated",
    org_id: ID,
    client_id: ID,
    agent_id: ID2,
    payload_schema: `levyrail.${type.replace(".", "_")}.v1`,
    payload: { summary: "x" },
    target: { host, url },
    estimate: { amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: T2,
  },
});

/** The evidence a refund read stores (Stripe and Shopify). */
const refund = (over: object = {}) => ({
  fetched_at: T,
  provider: "stripe",
  verdict: "pass",
  object_id: "re_3Abc",
  object_status: "succeeded",
  amount_minor: "5000",
  currency: "USD",
  created_at: T,
  last_edited_time: null,
  posted_at: null,
  properties_checked: null,
  failed: null,
  matched_by: "reported",
  error: null,
  ...over,
});
const READ = (over: object, result = "pass") => ({
  result_id: ID2,
  check: "connector_read",
  result,
  checked_at: T,
  evidence: refund(over),
});

/** A delegated connector action that SUCCEEDED and was read once. */
function receipt(
  type: ConnectorType,
  verification: { status: string; planned_checks: string[]; results: object[] },
  evidence_level: string,
  over: object = {},
) {
  const [, host, url] = TYPES[type];
  const to = verification.status;
  return {
    schema: "levyrail.receipt.v1",
    receipt_id: `rcpt_${ACTION}`,
    action_id: ACTION,
    workflow_id: null,
    type,
    execution_mode: "delegated",
    sandbox: false,
    evidence_level,
    target: { kind: "generic", host, url },
    snapshot: snapshot(type, host, url),
    policy: {
      version: 3,
      decision: "REQUIRE_APPROVAL",
      matched_rules: ["ask-for-refunds"],
      document_hash: H,
    },
    authorization: {
      status: "AUTHORIZED",
      expires_at: T2,
      approval: {
        decision: "approve",
        snapshot_hash: H,
        approver: { user_id: ID, display_name: "Ada" },
        decided_at: T,
      },
    },
    execution: {
      status: "SUCCEEDED",
      closed_at: T,
      reconciliation_pending: false,
      manual_check_required: false,
      attempts: [],
      report: { outcome: "succeeded", late: false, external_action_id: "re_3Abc", reported_at: T },
      token: { issued_at: T, expires_at: T2, state: "redeemed" },
    },
    verification,
    cost,
    events: [
      event(1, "authorization", "PENDING", "AUTHORIZED", "approval"),
      event(2, "execution", "NOT_STARTED", "DISPATCHING", "token"),
      event(3, "execution", "DISPATCHING", "SUCCEEDED", "report"),
      ...(to === "NOT_CHECKED" ? [] : [event(4, "verification", "NOT_CHECKED", to, "verifier")]),
    ],
    ...over,
  };
}
const verified = (type: ConnectorType, evidence: object) =>
  receipt(
    type,
    { status: "VERIFIED", planned_checks: ["connector_read"], results: [READ(evidence)] },
    "verified",
  );
const parses = (v: unknown) => ActionReceiptV1.safeParse(v).success;

describe("the contract and the adapters name the same types", () => {
  // Found in review of #800: the contract said `shopify.refund`, the adapter is `shopify.refund_order`.
  it("every adapter that plans a read is in the map, with its provider; Gmail is not", () => {
    const readable = [
      [stripeRefundAdapter, "stripe"],
      [shopifyRefundAdapter, "shopify"],
      [notionUpdatePageAdapter, "notion"],
      [slackPostMessageAdapter, "slack"],
      [discordPostMessageAdapter, "discord"],
      [blueskyPublishPostAdapter, "bluesky"],
      [teamsPostMessageAdapter, "teams"],
      [mailchimpCreateCampaignAdapter, "mailchimp"],
      [webflowPublishItemAdapter, "webflow"],
      [searchConsoleSubmitSitemapAdapter, "search_console"],
      [notionCreatePageAdapter, "notion"],
      [notionArchivePageAdapter, "notion"],
      [slackDeleteMessageAdapter, "slack"],
      [shopifyPublishProductAdapter, "shopify"],
      [shopifyPublishArticleAdapter, "shopify"],
      [shopifyUnpublishProductAdapter, "shopify"],
      [shopifyUnpublishArticleAdapter, "shopify"],
      [woocommerceRefundOrderAdapter, "woocommerce"],
      [woocommerceCreateProductAdapter, "woocommerce"],
    ] as const;
    const typesOf = (a: { types: readonly string[] | { domain: string } }): string[] =>
      "domain" in a.types ? [] : a.types.map(String);
    expect(Object.keys(CONNECTOR_TYPE_PROVIDER).sort()).toEqual(
      readable.flatMap(([a]) => typesOf(a)).sort(),
    );
    for (const [a, provider] of readable)
      for (const t of typesOf(a)) expect(CONNECTOR_TYPE_PROVIDER[t]).toBe(provider);
    for (const t of typesOf(gmailSendMessageAdapter))
      expect(CONNECTOR_TYPE_PROVIDER).not.toHaveProperty(t);
  });
});

describe("a verified connector receipt", () => {
  it("shows the pass of a Stripe refund read, and its evidence holds ids, amounts and times", () => {
    const v = verified("stripe.refund", {});
    expect(ActionReceiptV1.safeParse(v).error?.issues).toBeUndefined();
    const parsed = ActionReceiptV1.parse(v);
    expect(parsed.evidence_level).toBe("verified");
    expect(parsed.verification.planned_checks).toEqual(["connector_read"]);
  });

  it("is the same for each provider, with that provider's own evidence", () => {
    expect(parses(verified("shopify.refund_order", { provider: "shopify", currency: "EUR" }))).toBe(
      true,
    );
    expect(
      parses(
        verified("notion.update_page", {
          provider: "notion",
          object_id: "0123456789abcdef0123456789abcdef@2026-12-10T10:00:00Z",
          object_status: "active",
          amount_minor: null,
          currency: null,
          created_at: null,
          last_edited_time: T,
          properties_checked: "2",
          matched_by: null,
        }),
      ),
    ).toBe(true);
    expect(
      parses(
        verified("slack.post_message", {
          provider: "slack",
          object_id: "C0123456789:1733824800.000200",
          object_status: null,
          amount_minor: null,
          currency: null,
          created_at: null,
          posted_at: T,
        }),
      ),
    ).toBe(true);
  });

  it("a Webflow publish: verified with its publish time, or unknown item_not_found / not_published (F1b §3.1)", () => {
    const live = {
      provider: "webflow",
      object_id: "6512a3f4b5c6d7e8f9a0b1d3@2026-12-10T10:00:00.123Z",
      object_status: "live",
      amount_minor: null,
      currency: null,
      created_at: null,
      last_edited_time: T,
      properties_checked: "3",
      matched_by: null,
    };
    expect(ActionReceiptV1.safeParse(verified("webflow.publish_item", live)).error?.issues).toBe(
      undefined,
    );
    for (const error of ["item_not_found", "not_published"])
      expect(
        parses(
          receipt(
            "webflow.publish_item",
            {
              status: "UNKNOWN",
              planned_checks: ["connector_read"],
              results: [
                READ(
                  { ...live, verdict: "unknown", object_id: null, last_edited_time: null, error },
                  "unknown",
                ),
              ],
            },
            "self_reported",
          ),
        ),
        error,
      ).toBe(true);
    // A Webflow read is evidence of a Webflow action only.
    expect(parses(verified("notion.update_page", live))).toBe(false);
  });

  it("a Search Console sitemap: verified with its times and counts, or unknown pending / malformed (F1b §3.2)", () => {
    const downloaded = {
      provider: "search_console",
      object_id: `${"a".repeat(64)}@2026-12-10T10:00:00.000Z`,
      object_status: "downloaded",
      amount_minor: null,
      currency: null,
      created_at: null,
      submitted_at: T,
      downloaded_at: T,
      errors_count: "0",
      warnings_count: "12",
      matched_by: null,
    };
    expect(
      ActionReceiptV1.safeParse(verified("search_console.submit_sitemap", downloaded)).error
        ?.issues,
    ).toBe(undefined);
    const unknown = (over: object) =>
      receipt(
        "search_console.submit_sitemap",
        {
          status: "UNKNOWN",
          planned_checks: ["connector_read"],
          results: [READ({ ...downloaded, verdict: "unknown", ...over }, "unknown")],
        },
        "self_reported",
      );
    expect(parses(unknown({ error: "pending", object_status: "pending" }))).toBe(true);
    expect(parses(unknown({ error: "malformed", errors_count: null }))).toBe(true);
    // A count is a whole number as text, never signed, decimal or padded.
    for (const bad of ["-1", "1.5", "007", "", "1".repeat(20)])
      expect(
        parses(verified("search_console.submit_sitemap", { ...downloaded, errors_count: bad })),
        bad,
      ).toBe(false);
    // The fields came after the shape was published: evidence without them still parses.
    expect(parses(verified("stripe.refund", {}))).toBe(true);
    // A Search Console read is evidence of a Search Console action only.
    expect(parses(verified("webflow.publish_item", downloaded))).toBe(false);
  });

  it("is a mismatch with the failing check named (FAILED), or unknown with the reason (UNKNOWN)", () => {
    for (const failed of [
      "wrong_parent",
      "status",
      "currency",
      "amount",
      "object_older_than_token",
      "object_reused",
      "text",
      "properties",
      "unrecognised",
    ])
      expect(
        parses(
          receipt(
            "stripe.refund",
            {
              status: "FAILED",
              planned_checks: ["connector_read"],
              results: [READ({ verdict: "mismatch", failed }, "fail")],
            },
            "self_reported",
          ),
        ),
        failed,
      ).toBe(true);
    for (const error of [
      "no_credential",
      "provider_unavailable",
      "read_failed",
      "account_mismatch",
      "invalid_plan",
      "list_truncated",
      "read_truncated",
      "page_not_found",
      "pending",
      "ambiguous",
      "no_match",
      "reported_not_in_payment",
      "reported_not_in_channel",
      "same_second_as_token",
      "unrecognised",
    ])
      expect(
        parses(
          receipt(
            "stripe.refund",
            {
              status: "UNKNOWN",
              planned_checks: ["connector_read"],
              results: [
                READ({ verdict: "unknown", object_id: null, matched_by: null, error }, "unknown"),
              ],
            },
            "self_reported",
          ),
        ),
        error,
      ).toBe(true);
  });
});

describe("what a connector receipt refuses", () => {
  const pass = (type: ConnectorType, over: object) => verified(type, over);

  it("a read of another provider than the action's", () => {
    expect(parses(pass("stripe.refund", { provider: "shopify" }))).toBe(false);
    expect(parses(pass("slack.post_message", {}))).toBe(false);
  });

  it("the verdict and the result agree, and each verdict has its own fields", () => {
    expect(parses(pass("stripe.refund", { verdict: "mismatch", failed: "amount" }))).toBe(false);
    expect(parses(pass("stripe.refund", { failed: "amount" }))).toBe(false);
    expect(parses(pass("stripe.refund", { error: "read_failed" }))).toBe(false);
    expect(parses(pass("stripe.refund", { object_id: null }))).toBe(false);
    const fail = (over: object) =>
      receipt(
        "stripe.refund",
        {
          status: "FAILED",
          planned_checks: ["connector_read"],
          results: [READ({ verdict: "mismatch", failed: "amount", ...over }, "fail")],
        },
        "self_reported",
      );
    expect(parses(fail({}))).toBe(true);
    expect(parses(fail({ failed: null }))).toBe(false);
    expect(parses(fail({ error: "read_failed" }))).toBe(false);
    expect(parses(fail({ object_id: null }))).toBe(false);
    const unknown = (over: object) =>
      receipt(
        "stripe.refund",
        {
          status: "UNKNOWN",
          planned_checks: ["connector_read"],
          results: [
            READ({ verdict: "unknown", error: "no_match", failed: null, ...over }, "unknown"),
          ],
        },
        "self_reported",
      );
    expect(parses(unknown({}))).toBe(true);
    expect(parses(unknown({ failed: "amount" }))).toBe(false);
  });

  it("a name, a value, a text or a hash in the evidence, and a value outside the closed sets", () => {
    for (const extra of [
      { property_name: "Status" },
      { properties: { Status: "Done" } },
      { text: "hello" },
      { text_sha256: H },
      { customer_email: "a@b.example" },
    ])
      expect(parses(pass("stripe.refund", extra)), JSON.stringify(extra)).toBe(false);
    for (const over of [
      { failed: "typo" },
      { error: "typo" },
      { matched_by: "guess" },
      { verdict: "ok" },
      { provider: "paypal" },
      { amount_minor: "50.5" },
      { amount_minor: "-1" },
      { currency: "usd" },
      { object_id: "has a space" },
      { object_status: "Succeeded!" },
      { created_at: "yesterday" },
      { fetched_at: null },
      { fetched_at: "now" },
      { properties_checked: "many" },
    ])
      expect(parses(pass("stripe.refund", over)), JSON.stringify(over)).toBe(false);
  });

  it("a plan that is not the connector's one read", () => {
    const plan = (planned_checks: string[], type: ConnectorType = "stripe.refund") =>
      receipt(type, { status: "VERIFIED", planned_checks, results: [READ({})] }, "verified");
    expect(parses(plan(["connector_read"]))).toBe(true);
    expect(parses(plan([]))).toBe(false);
    expect(parses(plan(["http_check"]))).toBe(false);
    expect(parses(plan(["connector_read", "http_check"]))).toBe(false);
  });

  it("Gmail has no read: it plans nothing and is never VERIFIED", () => {
    const g = (planned_checks: string[], status = "NOT_CHECKED", results: object[] = []) =>
      receipt("gmail.send_message", { status, planned_checks, results }, "self_reported");
    expect(parses(g([]))).toBe(true);
    expect(parses(g(["connector_read"]))).toBe(false);
    expect(
      parses(
        receipt(
          "gmail.send_message",
          {
            status: "VERIFIED",
            planned_checks: ["connector_read"],
            results: [READ({ provider: "gmail" })],
          },
          "verified",
        ),
      ),
    ).toBe(false);
  });

  it("a connector read is evidence only of a connector action", () => {
    // Everything else is valid for an http.request (no plan to check), so the one fault is the
    // read of a provider that is not the type's: the error is at evidence.provider.
    const v = verified("stripe.refund", {}) as ReturnType<typeof verified> & { type: string };
    const bad = ActionReceiptV1.safeParse({
      ...v,
      type: "http.request",
      verification: { ...v.verification, planned_checks: [] },
    });
    expect(bad.success).toBe(false);
    const paths = bad.error?.issues.map((i) => i.path.join("."));
    expect(paths).toContain("verification.results.0.evidence.provider");
  });

  it("VERIFIED needs the read to have passed; a pass is not enough on a read that did not", () => {
    const status = (s: string, result: string, over: object, level: string) =>
      receipt(
        "stripe.refund",
        { status: s, planned_checks: ["connector_read"], results: [READ(over, result)] },
        level,
      );
    expect(
      parses(
        status(
          "VERIFIED",
          "unknown",
          { verdict: "unknown", error: "no_match", object_id: null, matched_by: null },
          "verified",
        ),
      ),
    ).toBe(false);
    expect(parses(status("NOT_CHECKED", "pass", {}, "self_reported"))).toBe(false);
  });
});
