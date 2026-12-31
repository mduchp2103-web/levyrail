// ADR-034 §9: the client's channel has a second name, `agency_registered_email`. Rows signed as
// `email_link` stay valid, and neither name is ever an agency's.
import { describe, expect, it } from "vitest";
import { ConfirmationPayload, ConfirmationV1 } from "../src/api/index.js";

const ID = "01900000-0000-7000-8000-000000000001";
const RECEIPT = "01900000-0000-7000-8000-000000000002";
const shared = {
  receipt_kind: "action",
  receipt_id: RECEIPT,
  receipt_version: 1,
  withdraws: null,
  confirmed_at: "2026-12-31T10:00:00.000Z",
};
const payload = (as: string, channel: string) => ({
  ...shared,
  iss: "https://levyrail.com",
  schema: "levyrail.confirmation.v1",
  confirmation_id: ID,
  receipt_payload_sha256: "a".repeat(64),
  as,
  channel,
});
const answer = (as: string, channel: string) => ({
  ...shared,
  id: ID,
  as,
  channel,
  signature_status: "pending",
});

describe.each([
  [
    "the signed payload",
    (as: string, ch: string) => ConfirmationPayload.safeParse(payload(as, ch)),
  ],
  ["the API's answer", (as: string, ch: string) => ConfirmationV1.safeParse(answer(as, ch))],
] as const)("%s", (_, parse) => {
  it.each([
    ["agency", "session", true],
    ["agency", "email_link", false],
    ["agency", "agency_registered_email", false],
    ["client", "session", false],
    ["client", "email_link", true],
    ["client", "agency_registered_email", true],
    ["client", "agency_registered_email ", false],
  ])("%s through %j: %s", (as, channel, ok) => {
    expect(parse(as, channel).success).toBe(ok);
  });
});
