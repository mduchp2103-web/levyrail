import { describe, expect, it } from "vitest";
import {
  ConfirmationConfirmedV1,
  ConfirmationList,
  ConfirmationViewV1,
  PublicConfirmation,
} from "../src/api/confirmations.js";

// ADR-034 §3.2 and §3.3 as amended by the signing amendment (branch
// claude/c3-adr034-confirmation-signing): the client's withdrawal and the read path.
const ID = "0a1b2c3d-0000-4000-8000-000000000001";
const ID2 = "0a1b2c3d-0000-4000-8000-000000000002";
const AT = "2026-12-24T23:00:00.000Z";

const view = {
  type: "shopify.product_update",
  verdict: "VERIFIED",
  checks: [{ check: "connector_read", result: "pass", checked_at: AT }],
  signature_status: "signed",
  agency_display_name: "Agency",
  client_confirmed_version: null,
};

const row = {
  id: ID,
  receipt_kind: "action",
  receipt_id: ID2,
  receipt_version: 2,
  as: "agency",
  channel: "session",
  withdraws: null,
  confirmed_at: AT,
  signature_status: "pending",
};

describe("the client's withdrawal through the link (§3.2 step 5)", () => {
  it("the view names the version of the active client confirmation, or null", () => {
    expect(ConfirmationViewV1.safeParse(view).success).toBe(true);
    expect(ConfirmationViewV1.safeParse({ ...view, client_confirmed_version: 1 }).success).toBe(
      true,
    );
    expect(ConfirmationViewV1.safeParse({ ...view, client_confirmed_version: 0 }).success).toBe(
      false,
    );
    const without: Record<string, unknown> = { ...view };
    delete without.client_confirmed_version;
    expect(ConfirmationViewV1.safeParse(without).success).toBe(false);
  });

  it("the click answers a confirmation or a withdrawal", () => {
    expect(
      ConfirmationConfirmedV1.safeParse({ as: "client", withdraws: null, confirmed_at: AT })
        .success,
    ).toBe(true);
    expect(
      ConfirmationConfirmedV1.safeParse({ as: "client", withdraws: ID, confirmed_at: AT }).success,
    ).toBe(true);
    expect(
      ConfirmationConfirmedV1.safeParse({ as: "agency", withdraws: null, confirmed_at: AT })
        .success,
    ).toBe(false);
  });
});

describe("how a receipt lists its confirmations (§3.2)", () => {
  const list = {
    data: [{ ...row, jws: null, anchors: [] }],
    state: [{ confirmation_id: ID, as: "agency", status: "active" }],
  };

  it("holds every row with its JWS once signed, and each confirmation's latest state", () => {
    expect(ConfirmationList.safeParse(list).success).toBe(true);
    expect(
      ConfirmationList.safeParse({
        ...list,
        state: [{ confirmation_id: ID, as: "agency", status: "withdrawn" }],
      }).success,
    ).toBe(true);
    expect(
      ConfirmationList.safeParse({
        ...list,
        state: [{ confirmation_id: ID, as: "agency", status: "other" }],
      }).success,
    ).toBe(false);
  });

  it("names no person and no address", () => {
    expect(
      ConfirmationList.safeParse({ ...list, data: [{ ...list.data[0], confirmed_by: "Ana" }] })
        .success,
    ).toBe(false);
    expect(
      ConfirmationList.safeParse({ ...list, data: [{ ...list.data[0], email: "a@b.example" }] })
        .success,
    ).toBe(false);
  });

  it("a host_private public receipt lists state only, never a JWS or an anchor", () => {
    const pub = { as: "client", confirmed_at: AT, status: "active" };
    expect(PublicConfirmation.safeParse(pub).success).toBe(true);
    expect(PublicConfirmation.safeParse({ ...pub, jws: "a.b.c" }).success).toBe(false);
  });
});
