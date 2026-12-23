// ADR-037 (Accepted, levyrail-ops #4 8000621683): the public page of an action verified by a
// connector read. The allowlist of §3 is closed: type, provider, verdict, evidence level, the
// read's times, when the action closed, the snapshot hash, signatures and anchors, and a target
// host only from the closed list of provider hosts (§4). A shop's own host is `host_private`: no
// target, no signature, no anchor. Every negative case changes one part of a valid page.
import { PUBLIC_PROVIDER_HOSTS, PublicReceiptV1 } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";

const ok = (v: unknown): boolean => PublicReceiptV1.safeParse(v).success;
const T = "2026-12-23T14:00:00.000Z";
const JWS = `${"e".repeat(86)}.${"e".repeat(200)}.${"s".repeat(86)}`;
const sig = { receipt_version: 1, kid: "lr-202612-1a2b3c4d", jws: JWS, signed_at: T };

const notion = {
  schema: "levyrail.public_receipt.v1",
  action_id: "01a2a37d-393d-7fd1-b564-da73982c6658",
  type: "notion.update_page",
  provider: "notion",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "api.notion.com" },
  execution: { status: "SUCCEEDED", closed_at: T },
  verification: {
    status: "VERIFIED",
    evidence_level: "verified",
    checks: [{ check: "connector_read", result: "pass", checked_at: T }],
  },
  signatures: [sig],
  unsigned_reason: null,
};
const shop = {
  ...notion,
  type: "shopify.refund_order",
  provider: "shopify",
  target: undefined,
  signatures: [],
  unsigned_reason: "host_private",
};
const without = (o: object, k: string): object =>
  Object.fromEntries(Object.entries(o).filter(([key]) => key !== k));

describe("ADR-037 §3: a connector receipt's public page", () => {
  it("is valid with the closed allowlist, signed or not yet signed", () => {
    expect(ok(notion)).toBe(true);
    // without its host only when it shows no signature (a signature carries the signed host)
    expect(ok(without(notion, "target"))).toBe(false);
    expect(
      ok({ ...without(notion, "target"), signatures: [], unsigned_reason: "not_signed_yet" }),
    ).toBe(true);
    expect(ok(without(notion, "execution"))).toBe(true);
    expect(ok({ ...notion, signatures: [], unsigned_reason: "not_signed_yet" })).toBe(true);
    expect(ok(without(without(notion, "signatures"), "unsigned_reason"))).toBe(true);
  });

  it("shows the provider exactly as the prefix of the type, and only on a connector receipt", () => {
    expect(ok(without(notion, "provider"))).toBe(false);
    expect(ok({ ...notion, provider: "slack" })).toBe(false);
    expect(ok({ ...notion, provider: "Notion" })).toBe(false);
    const http = {
      ...without(without(without(notion, "provider"), "execution"), "target"),
      type: "http.request",
      verification: { checks: [{ check: "http_check", result: "pass", checked_at: T }] },
    };
    expect(ok(http)).toBe(true);
    expect(ok({ ...http, provider: "http" })).toBe(false);
  });

  it("shows the verdict and evidence level, and when the action closed, and nothing more of it", () => {
    expect(ok({ ...notion, verification: without(notion.verification, "evidence_level") })).toBe(
      false,
    );
    expect(ok({ ...notion, verification: without(notion.verification, "status") })).toBe(false);
    // the SDKs compare execution.status with the signed payload whenever execution is shown
    expect(ok({ ...notion, execution: { closed_at: T } })).toBe(false);
    const attempts = [{ started_at: T, outcome: "succeeded" }];
    expect(ok({ ...notion, execution: { status: "SUCCEEDED", closed_at: T, attempts } })).toBe(
      false,
    );
    for (const k of ["authorization", "cost", "events"])
      expect(ok({ ...notion, [k]: {} }), k).toBe(false);
  });

  it("never shows an object id, a link, an account, a value or a person", () => {
    for (const extra of [
      { object_id: "page-123" },
      { account: "acme" },
      { amount: "100" },
      { title: "Q4 plan" },
      { author: "Ada" },
    ])
      expect(ok({ ...notion, ...extra }), JSON.stringify(extra)).toBe(false);
    expect(ok({ ...notion, snapshot: { ...notion.snapshot, title: "Q4 plan" } })).toBe(false);
    expect(ok({ ...notion, target: { host: "api.notion.com", post_id: "1" } })).toBe(false);
    const read = notion.verification.checks[0];
    for (const extra of [{ url: "https://api.notion.com/v1/pages/1" }, { page_id: "1" }])
      expect(
        ok({
          ...notion,
          verification: { ...notion.verification, checks: [{ ...read, ...extra }] },
        }),
      ).toBe(false);
  });

  it("shows a target host only from the closed list of provider hosts", () => {
    for (const host of PUBLIC_PROVIDER_HOSTS)
      expect(ok({ ...notion, target: { host } })).toBe(true);
    for (const host of ["acme.myshopify.com", "shop.example.com", "bsky.app"])
      expect(ok({ ...notion, target: { host } }), host).toBe(false);
  });
});

describe("ADR-037 §4: host_private", () => {
  it("is a connector receipt with no target, no signature and no anchor", () => {
    expect(ok(shop)).toBe(true);
    expect(ok({ ...shop, signatures: [sig] })).toBe(false);
    expect(ok({ ...shop, target: { host: "api.notion.com" } })).toBe(false);
    expect(ok({ ...shop, anchors: [] })).toBe(false);
  });

  it("is never the reason on another receipt", () => {
    const http = {
      ...without(without(without(shop, "provider"), "execution"), "target"),
      type: "http.request",
      verification: { checks: [{ check: "http_check", result: "pass", checked_at: T }] },
    };
    expect(ok(http)).toBe(false);
    expect(ok({ ...http, unsigned_reason: "not_signed_yet" })).toBe(true);
  });
});

describe("a receipt that mixes a connector read with another check", () => {
  it("keeps the generic shape: no connector fields and no host_private (spec §6.6)", () => {
    const mixed = {
      ...without(without(without(notion, "provider"), "execution"), "target"),
      verification: {
        checks: [
          { check: "connector_read", result: "pass", checked_at: T },
          { check: "http_check", result: "pass", checked_at: T },
        ],
      },
    };
    expect(ok(mixed)).toBe(true);
    expect(ok({ ...mixed, provider: "notion" })).toBe(false);
    expect(ok({ ...mixed, signatures: [], unsigned_reason: "host_private" })).toBe(false);
  });
});

describe("unchanged for a managed cms.publish_post receipt", () => {
  it("still needs its execution status and attempts", () => {
    const cms = {
      schema: "levyrail.public_receipt.v1",
      action_id: notion.action_id,
      type: "cms.publish_post",
      snapshot: { hash: "a".repeat(64), schema: "levyrail.cms_publish.v1", title: "Hello" },
      authorization: { status: "AUTHORIZED", approval: null },
      execution: {
        status: "SUCCEEDED",
        closed_at: T,
        attempts: [{ started_at: T, outcome: "succeeded" }],
      },
      verification: {
        status: "VERIFIED",
        checks: [{ check: "rest_readback", result: "pass", checked_at: T }],
      },
      cost: {
        currency: "USD",
        lines: [
          {
            kind: "publish",
            cost_status: "NOT_APPLICABLE",
            amount: { state: "not_applicable", note: "no_per_publish_fee" },
          },
        ],
        total: { state: "known", amount_micros: "0" },
      },
      events: [],
    };
    const parsed = PublicReceiptV1.safeParse(JSON.parse(JSON.stringify(cms)));
    expect(parsed.success).toBe(true);
    expect(ok({ ...cms, execution: { closed_at: T } })).toBe(false);
    expect(ok({ ...cms, provider: "cms" })).toBe(false);
  });
});
