import { describe, expect, it } from "vitest";
import {
  CONFIRMATION_JWS_TYP,
  ConfirmationConfirmRequest,
  ConfirmationEmailV1,
  ConfirmationPayload,
  ConfirmationV1,
  ConfirmationViewV1,
  CreateConfirmationLinkRequest,
  CreateConfirmationRequest,
  MAX_CONFIRMATION_JWS,
  PutConfirmationEmailRequest,
  CheckConfirmationEmailRequest,
} from "../src/api/confirmations.js";

const ID = "0a1b2c3d-0000-4000-8000-000000000001";
const ID2 = "0a1b2c3d-0000-4000-8000-000000000002";
const payload = {
  iss: "https://api.levyrail.com",
  schema: "levyrail.confirmation.v1",
  confirmation_id: ID,
  receipt_kind: "action",
  receipt_id: ID2,
  receipt_version: 3,
  receipt_payload_sha256: "b".repeat(64),
  as: "agency",
  channel: "session",
  withdraws: null,
  confirmed_at: "2026-12-24T23:00:00.000Z",
};
const pay = (over: Record<string, unknown>) =>
  ConfirmationPayload.safeParse({ ...payload, ...over }).success;

describe("levyrail.confirmation.v1 (ADR-034 §3.3)", () => {
  it("accepts an agency confirmation and a client withdrawal", () => {
    expect(pay({})).toBe(true);
    expect(pay({ as: "client", channel: "email_link", withdraws: ID2.replace("2", "3") })).toBe(
      true,
    );
  });

  it("refuses another key, a name, a string version and a time without milliseconds", () => {
    expect(pay({ agency_name: "x" })).toBe(false);
    expect(pay({ receipt_version: "3" })).toBe(false);
    expect(pay({ receipt_version: 0 })).toBe(false);
    expect(pay({ confirmed_at: "2026-12-24T23:00:00Z" })).toBe(false);
    expect(pay({ confirmation_id: ID.toUpperCase() })).toBe(false);
  });

  it("binds the role to its channel, a verification to version 1, and no self-withdrawal", () => {
    expect(pay({ as: "client", channel: "session" })).toBe(false);
    expect(pay({ as: "agency", channel: "email_link" })).toBe(false);
    expect(pay({ receipt_kind: "verification", receipt_version: 2 })).toBe(false);
    expect(pay({ receipt_kind: "verification", receipt_version: 1 })).toBe(true);
    expect(pay({ withdraws: ID })).toBe(false);
  });

  it("names its header and the JWS cap", () => {
    expect(CONFIRMATION_JWS_TYP).toBe("levyrail-confirmation+jws");
    // a 16 KiB payload, the header {alg, kid, typ} and the signature, in base64url (ADR-018 §6)
    expect(MAX_CONFIRMATION_JWS).toBe(22036);
  });
});

describe("the session routes (ADR-034 §3.2)", () => {
  const row = {
    id: ID,
    receipt_kind: "action",
    receipt_id: ID2,
    receipt_version: 3,
    as: "agency",
    channel: "session",
    withdraws: null,
    confirmed_at: "2026-12-24T23:00:00.000Z",
    signature_status: "pending",
  };

  it("an answered row names no person", () => {
    expect(ConfirmationV1.safeParse(row).success).toBe(true);
    expect(ConfirmationV1.safeParse({ ...row, confirmed_by: "Ana" }).success).toBe(false);
    expect(ConfirmationV1.safeParse({ ...row, user_id: ID }).success).toBe(false);
  });

  it("confirms as the agency or withdraws, and names no client", () => {
    expect(CreateConfirmationRequest.safeParse({ as: "agency" }).success).toBe(true);
    expect(CreateConfirmationRequest.safeParse({ withdraws: ID }).success).toBe(true);
    expect(CreateConfirmationRequest.safeParse({ as: "client" }).success).toBe(false);
    expect(CreateConfirmationRequest.safeParse({ as: "agency", withdraws: ID }).success).toBe(
      false,
    );
    expect(CreateConfirmationLinkRequest.safeParse({}).success).toBe(true);
    expect(CreateConfirmationLinkRequest.safeParse({ client_id: ID }).success).toBe(false);
  });

  it("the address: set, checked with six digits, shown with its status", () => {
    expect(PutConfirmationEmailRequest.safeParse({ email: "ops@client.example" }).success).toBe(
      true,
    );
    expect(PutConfirmationEmailRequest.safeParse({ email: "not an address" }).success).toBe(false);
    expect(CheckConfirmationEmailRequest.safeParse({ code: "012345" }).success).toBe(true);
    expect(CheckConfirmationEmailRequest.safeParse({ code: "12345" }).success).toBe(false);
    expect(ConfirmationEmailV1.safeParse({ email: null, status: "none" }).success).toBe(true);
    expect(ConfirmationEmailV1.safeParse({ email: null, status: "checked" }).success).toBe(false);
  });
});

describe("the link routes (ADR-034 §3.2)", () => {
  const token = "A".repeat(22);

  it("take the token in the body only, 128 bits in base64url", () => {
    expect(ConfirmationConfirmRequest.safeParse({ token }).success).toBe(true);
    expect(ConfirmationConfirmRequest.safeParse({ token, withdraws: ID }).success).toBe(false);
    expect(ConfirmationConfirmRequest.safeParse({ token: "A".repeat(21) }).success).toBe(false);
    expect(ConfirmationConfirmRequest.safeParse({ token, as: "agency" }).success).toBe(false);
  });

  it("the view shows its allowlist only, for a VERIFIED receipt", () => {
    const view = {
      type: "shopify.product_update",
      verdict: "VERIFIED",
      checks: [{ check: "connector_read", result: "pass", checked_at: "2026-12-24T23:00:00.000Z" }],
      signature_status: "signed",
      agency_display_name: "Agency",
    };
    expect(ConfirmationViewV1.safeParse(view).success).toBe(true);
    expect(ConfirmationViewV1.safeParse({ ...view, verdict: "MISMATCH" }).success).toBe(false);
    expect(ConfirmationViewV1.safeParse({ ...view, cost: "1" }).success).toBe(false);
    expect(ConfirmationViewV1.safeParse({ ...view, email: "a@b.example" }).success).toBe(false);
    expect(ConfirmationViewV1.safeParse({ ...view, receipt_id: ID }).success).toBe(false);
  });
});
