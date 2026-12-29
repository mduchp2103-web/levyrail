// F12-1 (ADR-006 §7.2 items 1 and 2): `httpCheckIneligible` and the plan of an `http.request`.
import { describe, expect, it } from "vitest";
import {
  actionSnapshot,
  canonicalPayload,
  httpCheckIneligible,
  httpRequestAdapter as adapter,
} from "../src/index.js";

const base = { method: "POST", url: "https://shop.example.com/v1/orders", summary: "Create order" };
const withCheck = (url: string, expect: Record<string, unknown>, target = base.url) => ({
  ...base,
  url: target,
  verification: { check: "http_check", url, expect },
});
const snap = (payload: unknown) =>
  actionSnapshot({
    action_type: "http.request",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    ...adapter.prepare(canonicalPayload(payload)),
    estimate: { state: "known", amount_micros: "1", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-10T10:00:00.000Z",
  }).snapshot;
const verdict = (payload: unknown) => {
  const s = snap(payload);
  return { reason: httpCheckIneligible(s), plan: adapter.verification_plan(s).map((c) => c.check) };
};

const ON = "https://shop.example.com/orders/1234";
const content = { status: 200, body_contains: "Order 1234" };

describe("F12-1: an http_check is planned only on the action's own host, naming content", () => {
  it.each([
    ["body_contains", ON, content, base.url],
    ["body_sha256", ON, { status: 200, body_sha256: "a".repeat(64) }, base.url],
    ["the target URL itself", base.url, content, base.url],
    [
      "the same non-default port",
      "https://shop.example.com:8443/o/1",
      content,
      "https://shop.example.com:8443/v1",
    ],
    ["upper case in the check", "https://SHOP.example.com/orders/1234", content, base.url],
    [
      "another port of the same name",
      "https://shop.example.com:8443/orders/1234",
      content,
      base.url,
    ],
    ["a trailing dot on the check", "https://shop.example.com./orders/1234", content, base.url],
    ["a trailing dot on the target", ON, content, "https://shop.example.com./v1/orders"],
  ])("eligible: %s", (_what, url, exp, target) => {
    expect(verdict(withCheck(url, exp, target))).toEqual({ reason: null, plan: ["http_check"] });
  });

  it.each([
    ["another host", "https://status.example.org/ok", base.url],
    ["a subdomain of the target", "https://www.shop.example.com/orders/1234", base.url],
    ["the parent of the target", "https://example.com/orders/1234", base.url],
    ["a trailing dot on a subdomain", "https://www.shop.example.com./orders/1234", base.url],
  ])("not on the target: %s", (_what, url, target) => {
    expect(verdict(withCheck(url, content, target))).toEqual({
      reason: "check_not_on_target",
      plan: [],
    });
  });

  it("a status alone names no content", () => {
    expect(verdict(withCheck(ON, { status: 200 }))).toEqual({
      reason: "check_status_only",
      plan: [],
    });
  });

  it("no check declared: nothing to plan, nothing to say", () => {
    expect(verdict(base)).toEqual({ reason: null, plan: [] });
  });

  it("an ineligible check is accepted and kept in the snapshot for the approver", () => {
    const s = snap(withCheck("https://status.example.org/ok", { status: 200 }));
    expect(s.payload.verification).toEqual({
      check: "http_check",
      url: "https://status.example.org/ok",
      expect: { status: 200 },
    });
  });
});

describe("F12-1: the host is read from the stored canonical href, whatever its length", () => {
  it("a check whose canonical href outgrows 2048 characters is still on the target host", () => {
    const long = `https://shop.example.com/${"é".repeat(600)}`;
    const s = snap(withCheck(long, content));
    const stored = (s.payload as { verification: { url: string } }).verification.url;
    expect(stored.length).toBeGreaterThan(2048);
    expect(verdict(withCheck(long, content))).toEqual({ reason: null, plan: ["http_check"] });
  });
});
