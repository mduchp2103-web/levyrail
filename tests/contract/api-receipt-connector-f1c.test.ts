// F1c (docs/debut/f1c-notion-shopify-content-spec.md §6): the receipt of `notion.create_page`,
// `shopify.publish_product` and `shopify.publish_article` is the receipt of every connector action:
// provider `notion` or `shopify`, its one `connector_read`, and the evidence of §4. The map of the
// contract is found from the adapters themselves, so an adapter that verifies and is not in the
// map is caught without a list to keep up to date.
import * as connectors from "../../packages/connectors-verified/src/index.js";
import {
  ActionReceiptV1,
  CONNECTOR_TYPE_PROVIDER,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

type AdapterLike = {
  types: readonly string[] | { domain: string };
  capabilities: { verify: boolean };
};
const isAdapter = (v: unknown): v is AdapterLike =>
  typeof v === "object" &&
  v !== null &&
  "types" in v &&
  "capabilities" in v &&
  typeof (v as AdapterLike).capabilities === "object";
const adapters: AdapterLike[] = Object.values(connectors as Record<string, unknown>).filter(
  isAdapter,
);
const typesOf = (a: AdapterLike): string[] => ("domain" in a.types ? [] : a.types.map(String));

describe("every adapter that reads back is in the receipt's map", () => {
  it("finds the F1c adapters among the exports", () => {
    const all = adapters.flatMap(typesOf);
    for (const t of ["notion.create_page", "shopify.publish_product", "shopify.publish_article"])
      expect(all).toContain(t);
  });

  it("maps each type of a verifying adapter to its provider, and nothing else", () => {
    const readable = adapters.filter((a) => a.capabilities.verify).flatMap(typesOf);
    for (const t of readable) expect(CONNECTOR_TYPE_PROVIDER[t], t).toBe(t.split(".")[0]);
    expect(Object.keys(CONNECTOR_TYPE_PROVIDER).sort()).toEqual([...readable].sort());
    for (const a of adapters.filter((x) => !x.capabilities.verify))
      for (const t of typesOf(a)) expect(CONNECTOR_TYPE_PROVIDER).not.toHaveProperty(t);
  });
});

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
const known = (micros: string, basis: string) => ({ state: "known", amount_micros: micros, basis });
const na = (note: string) => ({ state: "not_applicable", note });
const cost = {
  currency: "USD",
  lines: [
    {
      kind: "action",
      operation_id: ID,
      cost_status: "METERED",
      amount: known("0", "customer_reported"),
      estimated: known("0", "customer_estimate"),
      reserved: na("settled"),
      metered: known("0", "customer_reported"),
      reconciled: na("no_billing_source"),
    },
  ],
  total: { state: "known", amount_micros: "0" },
};

const F1C = {
  "notion.create_page": ["api.notion.com", "https://api.notion.com/v1/pages"],
  "shopify.publish_product": ["shop.myshopify.com", "https://shop.myshopify.com/admin"],
  "shopify.publish_article": ["shop.myshopify.com", "https://shop.myshopify.com/admin"],
} as const;
type F1cType = keyof typeof F1C;

/** The evidence each F1c read stores (F1c §4): ids, a status, a time, a count; never content. */
const NOTION = {
  fetched_at: T,
  provider: "notion",
  verdict: "pass",
  object_id: "59833787-2cf9-4fdf-8782-e53db20768a5@2026-12-10T09:59:00.000Z",
  object_status: "active",
  amount_minor: null,
  currency: null,
  created_at: "2026-12-10T09:59:00.000Z",
  last_edited_time: null,
  posted_at: null,
  properties_checked: "2",
  failed: null,
  matched_by: null,
  error: null,
};
const SHOPIFY = {
  ...NOTION,
  provider: "shopify",
  object_id: "gid://shopify/Product/1@2026-12-10T09:59:00Z",
  object_status: "published",
  created_at: "2026-12-10T09:59:00Z",
  properties_checked: null,
};

function verifiedReceipt(type: F1cType, evidence: object) {
  const [host, url] = F1C[type];
  return {
    schema: "levyrail.receipt.v1",
    receipt_id: `rcpt_${ACTION}`,
    action_id: ACTION,
    workflow_id: null,
    type,
    execution_mode: "delegated",
    sandbox: false,
    evidence_level: "verified",
    target: { kind: "generic", host, url },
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
        target: { host, url },
        estimate: { amount_micros: "0", currency: "USD", basis: "customer_estimate" },
        expires_at: T2,
      },
    },
    policy: { version: 3, decision: "REQUIRE_APPROVAL", matched_rules: ["ask"], document_hash: H },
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
      report: { outcome: "succeeded", late: false, external_action_id: "x", reported_at: T },
      token: { issued_at: T, expires_at: T2, state: "redeemed" },
    },
    verification: {
      status: "VERIFIED",
      planned_checks: ["connector_read"],
      results: [
        { result_id: ID2, check: "connector_read", result: "pass", checked_at: T, evidence },
      ],
    },
    cost,
    events: [
      event(1, "authorization", "PENDING", "AUTHORIZED", "approval"),
      event(2, "execution", "NOT_STARTED", "DISPATCHING", "token"),
      event(3, "execution", "DISPATCHING", "SUCCEEDED", "report"),
      event(4, "verification", "NOT_CHECKED", "VERIFIED", "verifier"),
    ],
  };
}

describe("an F1c receipt (F1c §6)", () => {
  it("a Notion page created and read back is VERIFIED on its one connector_read", () => {
    const r = ActionReceiptV1.safeParse(verifiedReceipt("notion.create_page", NOTION));
    expect(r.error?.issues).toBeUndefined();
    expect(r.data?.verification.planned_checks).toEqual(["connector_read"]);
  });

  it("a Shopify product or article published and read back is VERIFIED the same way", () => {
    for (const type of ["shopify.publish_product", "shopify.publish_article"] as const)
      expect(ActionReceiptV1.safeParse(verifiedReceipt(type, SHOPIFY)).error?.issues, type).toBe(
        undefined,
      );
  });

  it("a read of another provider is not evidence of an F1c action", () => {
    expect(ActionReceiptV1.safeParse(verifiedReceipt("notion.create_page", SHOPIFY)).success).toBe(
      false,
    );
    expect(
      ActionReceiptV1.safeParse(verifiedReceipt("shopify.publish_product", NOTION)).success,
    ).toBe(false);
  });

  it("plans the connector_read and never a declared http_check", () => {
    const r = verifiedReceipt("notion.create_page", NOTION);
    const http = {
      ...r,
      evidence_level: "self_reported",
      verification: { status: "NOT_CHECKED", planned_checks: ["http_check"], results: [] },
      events: r.events.slice(0, 3),
    };
    expect(ActionReceiptV1.safeParse(http).success).toBe(false);
  });
});
