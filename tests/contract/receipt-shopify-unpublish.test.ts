// ADR-020 §3.2, A2: the evidence the Shopify reverse judge gives is a valid receipt, for every
// verdict. Each judge output, completed as the worker stores it, is run through `ActionReceiptV1`:
// a pass VERIFIED, a mismatch FAILED, an unknown UNKNOWN. Found in review: a mismatch with no
// unpublish event had no `object_id`, which the receipt refuses (a mismatch names its object).
import {
  type ConnectorRead,
  type ShopifyContentStateObject,
  judgeShopifyUnpublished as judge,
  shopifyUnpublishArticleAdapter,
  shopifyUnpublishProductAdapter,
} from "../../packages/connectors-verified/src/index.js";
import { ActionReceiptV1 } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ACTION = "01900000-0000-7000-8000-0000000000aa";
const ID = "01900000-0000-7000-8000-000000000001";
const ID2 = "01900000-0000-7000-8000-000000000002";
const T = "2026-12-18T10:00:50Z";
const T2 = "2026-12-18T10:10:00Z";
const TOKEN = "2026-12-18T10:00:40.000Z";
const H = "a".repeat(64);
const HOST = "shop.myshopify.com";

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
const money = (micros: string, basis: string) => ({ state: "known", amount_micros: micros, basis });
const na = (note: string) => ({ state: "not_applicable", note });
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

/** The receipt of a delegated Shopify unpublish that SUCCEEDED and was read once. */
function receipt(type: string, evidence: Record<string, unknown>, result: string) {
  const status = { pass: "VERIFIED", fail: "FAILED", unknown: "UNKNOWN" }[result] ?? "?";
  return {
    schema: "levyrail.receipt.v1",
    receipt_id: `rcpt_${ACTION}`,
    action_id: ACTION,
    workflow_id: null,
    type,
    execution_mode: "delegated",
    sandbox: false,
    evidence_level: status === "VERIFIED" ? "verified" : "self_reported",
    target: { kind: "generic", host: HOST, url: `https://${HOST}/admin` },
    snapshot: {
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
        target: { host: HOST, url: `https://${HOST}/admin` },
        estimate: { amount_micros: "0", currency: "USD", basis: "customer_estimate" },
        expires_at: T2,
      },
    },
    policy: {
      version: 3,
      decision: "REQUIRE_APPROVAL",
      matched_rules: ["ask-for-undo"],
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
      report: { outcome: "succeeded", late: false, external_action_id: null, reported_at: T },
      token: { issued_at: TOKEN, expires_at: T2, state: "redeemed" },
    },
    verification: {
      status,
      planned_checks: ["connector_read"],
      results: [
        {
          result_id: ID2,
          check: "connector_read",
          result,
          checked_at: T,
          // what the worker adds to the judge's evidence: the read's time, and the fields no
          // Shopify content read fills
          evidence: {
            fetched_at: T,
            amount_minor: null,
            currency: null,
            created_at: null,
            posted_at: null,
            submitted_at: null,
            downloaded_at: null,
            errors_count: null,
            warnings_count: null,
            properties_checked: null,
            matched_by: null,
            ...evidence,
          },
        },
      ],
    },
    cost,
    events: [
      event(1, "authorization", "PENDING", "AUTHORIZED", "approval"),
      event(2, "execution", "NOT_STARTED", "DISPATCHING", "token"),
      event(3, "execution", "DISPATCHING", "SUCCEEDED", "report"),
      event(4, "verification", "NOT_CHECKED", status, "verifier"),
    ],
  };
}

const PRODUCT: ShopifyContentStateObject = {
  id: "7001",
  blog_id: null,
  status: "draft",
  published_at: null,
  unpublished_at: "2026-12-18T10:00:41Z",
};
const ARTICLE: ShopifyContentStateObject = {
  id: "9001",
  blog_id: "55",
  status: null,
  published_at: null,
  unpublished_at: "2026-12-18T11:00:41+01:00",
};
const read = (objects: unknown[], truncated = false): ConnectorRead<ShopifyContentStateObject> => ({
  result: "ok",
  context: { token_issued_at: TOKEN, reported_object_id: null },
  objects: objects as ShopifyContentStateObject[],
  truncated,
});
const plan = (kind: "product" | "article") => ({
  provider: "shopify",
  shop: HOST,
  kind,
  blog_id: kind === "article" ? "55" : null,
  id: kind === "article" ? "9001" : "7001",
});

describe("every verdict of the Shopify reverse judge is a valid receipt", () => {
  const cases: [string, "product" | "article", ConnectorRead<ShopifyContentStateObject>, string][] =
    [
      ["pass, product", "product", read([PRODUCT]), "pass"],
      ["pass, article with an offset time", "article", read([ARTICLE]), "pass"],
      [
        "mismatch: still published, no event",
        "product",
        read([{ ...PRODUCT, status: "active", published_at: T, unpublished_at: null }]),
        "fail",
      ],
      [
        "mismatch: another object, no event",
        "product",
        read([{ ...PRODUCT, id: "7002", unpublished_at: null }]),
        "fail",
      ],
      [
        "mismatch: the event is older than the token",
        "product",
        read([{ ...PRODUCT, unpublished_at: "2026-12-18T09:00:00Z" }]),
        "fail",
      ],
      ["unknown: no event", "product", read([{ ...PRODUCT, unpublished_at: null }]), "unknown"],
      [
        "unknown: the token's second",
        "product",
        read([{ ...PRODUCT, unpublished_at: TOKEN }]),
        "unknown",
      ],
      ["unknown: nothing found", "product", read([]), "unknown"],
      ["unknown: truncated", "product", read([PRODUCT], true), "unknown"],
      ["unknown: malformed", "product", read([{ ...PRODUCT, status: "ACTIVE" }]), "unknown"],
    ];

  it.each(cases)("%s", (_why, kind, answer, expected) => {
    const r = judge(plan(kind), answer);
    expect(r.result).toBe(expected);
    const type = kind === "product" ? "shopify.unpublish_product" : "shopify.unpublish_article";
    const v = receipt(type, r.evidence, r.result);
    expect(ActionReceiptV1.safeParse(v).error?.issues).toBeUndefined();
  });

  it("names both reverse types, so the receipt reads them through Shopify", () => {
    expect(shopifyUnpublishProductAdapter.types).toEqual(["shopify.unpublish_product"]);
    expect(shopifyUnpublishArticleAdapter.types).toEqual(["shopify.unpublish_article"]);
  });
});
