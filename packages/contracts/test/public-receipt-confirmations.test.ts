import { describe, expect, it } from "vitest";
import { PublicReceiptV1 } from "../src/api/auth.js";

// ADR-034 §3.2 (amended 25/12/2026), finding F4-10: a published action receipt lists its
// confirmations as the private list does; a `host_private` one (ADR-037 §4) lists each
// confirmation's side, time and state only, never a JWS or an anchor entry.
const ACTION = "0a1b2c3d-0000-4000-8000-0000000000a1";
const CONF = "0a1b2c3d-0000-4000-8000-0000000000c1";
const AT = "2026-12-24T23:00:00.000Z";

const receipt = (extra: Record<string, unknown> = {}) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: ACTION,
  type: "shopify.product_update",
  provider: "shopify",
  snapshot: { hash: "a".repeat(64) },
  verification: {
    status: "VERIFIED",
    evidence_level: "verified",
    checks: [{ check: "connector_read", result: "pass", checked_at: AT }],
  },
  ...extra,
});
const hostPrivate = { signatures: [], unsigned_reason: "host_private" };
// a receipt that shows its provider's host lists the whole list
const shown = (extra: Record<string, unknown> = {}) =>
  receipt({
    type: "stripe.refund",
    provider: "stripe",
    target: { host: "api.stripe.com" },
    ...extra,
  });

const row = (over: Record<string, unknown> = {}) => ({
  id: CONF,
  receipt_kind: "action",
  receipt_id: ACTION,
  receipt_version: 1,
  as: "agency",
  channel: "session",
  withdraws: null,
  confirmed_at: AT,
  signature_status: "pending",
  signatures: [],
  anchors: [],
  address_changed_since_confirmation: false,
  ...over,
});
const list = (over: Record<string, unknown> = {}) => ({
  data: [row(over)],
  state: [{ confirmation_id: CONF, as: "agency", status: "active" }],
});
const stateOnly = [
  { as: "agency", confirmed_at: AT, status: "active", address_changed_since_confirmation: false },
];
const ok = (b: unknown) => PublicReceiptV1.safeParse(b).success;

describe("PublicReceiptV1 confirmations (ADR-034 §3.2, F4-10)", () => {
  it("a receipt lists its confirmations as the private list does", () => {
    expect(ok(shown({ confirmations: list() }))).toBe(true);
  });
  it("an empty list is a list", () => {
    expect(ok(shown({ confirmations: { data: [], state: [] } }))).toBe(true);
  });
  it("a host_private receipt lists state only", () => {
    expect(ok(receipt({ ...hostPrivate, confirmations: stateOnly }))).toBe(true);
  });
  it("a host_private receipt never shows a confirmation's JWS or anchor", () => {
    expect(ok(receipt({ ...hostPrivate, confirmations: list() }))).toBe(false);
  });
  it("every row confirms this receipt", () => {
    const other = "0a1b2c3d-0000-4000-8000-0000000000a2";
    expect(ok(shown({ confirmations: list({ receipt_id: other }) }))).toBe(false);
  });
  it("a connector receipt that shows no host shows no confirmation's JWS or anchor", () => {
    const signed = list({
      signature_status: "signed",
      signatures: [{ kid: "lr-202612-1a2b3c4d", jws: "eyJh.eyJi.c2ln", signed_at: AT }],
    });
    expect(ok(receipt({ confirmations: signed }))).toBe(false);
    expect(
      ok(receipt({ signatures: [], unsigned_reason: "not_signed_yet", confirmations: signed })),
    ).toBe(false);
    expect(ok(receipt({ confirmations: list() }))).toBe(false);
  });
  it("a connector receipt that shows no host lists state only, signed or not (C14 S1)", () => {
    expect(ok(receipt({ confirmations: stateOnly }))).toBe(true);
    expect(
      ok(receipt({ signatures: [], unsigned_reason: "not_signed_yet", confirmations: stateOnly })),
    ).toBe(true);
  });
  it("a receipt that shows its host lists the whole list", () => {
    expect(ok(shown({ confirmations: list() }))).toBe(true);
    expect(ok(shown({ confirmations: stateOnly }))).toBe(false);
  });
  it("an action receipt lists no confirmation of a verification", () => {
    expect(ok(shown({ confirmations: list({ receipt_kind: "verification" }) }))).toBe(false);
  });
});
