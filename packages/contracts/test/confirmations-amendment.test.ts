import { describe, expect, it } from "vitest";
import { ConfirmationAnchor } from "../src/api/receipt-anchor.js";
import {
  ConfirmationConfirmedV1,
  ConfirmationList,
  ConfirmationPayload,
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
  address_changed_since_confirmation: false,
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
      ConfirmationConfirmedV1.safeParse({ as: "client", withdrawn: false, confirmed_at: AT })
        .success,
    ).toBe(true);
    expect(
      ConfirmationConfirmedV1.safeParse({ as: "client", withdrawn: true, confirmed_at: AT })
        .success,
    ).toBe(true);
    expect(
      ConfirmationConfirmedV1.safeParse({ as: "agency", withdrawn: false, confirmed_at: AT })
        .success,
    ).toBe(false);
  });
});

describe("how a receipt lists its confirmations (§3.2)", () => {
  const list = {
    data: [{ ...row, signatures: [], anchors: [] }],
    state: [{ confirmation_id: ID, as: "agency", status: "active" }],
  };

  it("holds every row with its JWS once signed, and each confirmation's latest state", () => {
    expect(ConfirmationList.safeParse(list).success).toBe(true);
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
    const pub = {
      as: "client",
      confirmed_at: AT,
      status: "active",
      address_changed_since_confirmation: false,
    };
    expect(PublicConfirmation.safeParse(pub).success).toBe(true);
    expect(PublicConfirmation.safeParse({ ...pub, jws: "a.b.c" }).success).toBe(false);
  });
});

const KID = "lr-202612-1a2b3c4d";
const H = (c: string) => c.repeat(64);
const JWS = "eyJh.eyJi.c2ln";
const anchor = (over: Record<string, unknown> = {}) => ({
  schema: "levyrail.confirmation_anchor.v1",
  confirmation_id: ID,
  kid: KID,
  period: "2026-12-16",
  tree_size: 16,
  leaf_index: 5,
  salt: H("1"),
  path: [H("2"), H("3"), H("4"), H("5")],
  root: H("6"),
  chains: [
    {
      chain: "eip155:8453",
      tx: `0x${H("a")}`,
      status: "anchored",
      block: "24681012",
      block_time: "2026-12-17T00:16:04.000Z",
    },
  ],
  ...over,
});
const signedRow = {
  ...row,
  signature_status: "signed",
  signatures: [{ kid: KID, jws: JWS, signed_at: AT }],
  anchors: [anchor()],
};
const state = (status = "active") => [{ confirmation_id: ID, as: "agency", status }];
const listOk = (data: unknown[], st: unknown[] = state()) =>
  ConfirmationList.safeParse({ data, state: st }).success;

describe("levyrail.confirmation_anchor.v1 (ADR-023 §4.1, amended)", () => {
  it("accepts an entry and refuses each other form", () => {
    expect(ConfirmationAnchor.safeParse(anchor()).success).toBe(true);
    for (const over of [
      { schema: "levyrail.receipt_anchor.v1" },
      { receipt_version: 1 },
      { confirmation_id: ID.toUpperCase() },
      { kid: undefined },
      { tree_size: 12 },
      { chains: [...anchor().chains, ...anchor().chains] },
    ])
      expect(ConfirmationAnchor.safeParse(anchor(over)).success, JSON.stringify(over)).toBe(false);
  });
});

describe("the list's rows and state (review at 42de52f6)", () => {
  it("binds signatures to the status, and anchors to this row's signatures", () => {
    expect(listOk([signedRow])).toBe(true);
    expect(listOk([{ ...signedRow, signatures: [], anchors: [] }])).toBe(false);
    expect(listOk([{ ...row, signatures: signedRow.signatures, anchors: [] }])).toBe(false);
    expect(listOk([{ ...signedRow, signatures: [{ kid: KID, jws: "", signed_at: AT }] }])).toBe(
      false,
    );
    expect(listOk([{ ...signedRow, anchors: [anchor({ confirmation_id: ID2 })] }])).toBe(false);
    expect(listOk([{ ...signedRow, anchors: [anchor({ kid: "lr-202701-00000002" })] }])).toBe(
      false,
    );
    expect(listOk([{ ...signedRow, anchors: [anchor(), anchor()] }])).toBe(false);
    expect(
      listOk([{ ...signedRow, signatures: [...signedRow.signatures, ...signedRow.signatures] }]),
    ).toBe(false);
    expect(listOk([{ ...signedRow, channel: "email_link" }])).toBe(false);
  });

  it("one state per confirmation, its side, withdrawn exactly when named, oldest first", () => {
    const W = "0a1b2c3d-0000-4000-8000-000000000003";
    const withdrawal = {
      ...row,
      id: W,
      withdraws: ID,
      confirmed_at: "2026-12-25T00:00:00.000Z",
      signatures: [],
      anchors: [],
    };
    const first = { ...row, signatures: [], anchors: [] };
    expect(listOk([first, withdrawal], state("withdrawn"))).toBe(true);
    expect(listOk([first, withdrawal], state("active"))).toBe(false);
    expect(listOk([first], state("withdrawn"))).toBe(false);
    expect(listOk([withdrawal, first], state("withdrawn"))).toBe(false);
    expect(listOk([first], [])).toBe(false);
    expect(listOk([first], [...state(), ...state()])).toBe(false);
    expect(listOk([first], [{ confirmation_id: ID, as: "client", status: "active" }])).toBe(false);
    expect(listOk([first], [{ confirmation_id: W, as: "agency", status: "active" }])).toBe(false);
    expect(ConfirmationList.safeParse({ data: [first], state: state(), extra: 1 }).success).toBe(
      false,
    );
  });

  it("each closed value and key", () => {
    expect(ConfirmationViewV1.safeParse({ ...view, client_confirmed_version: 1.5 }).success).toBe(
      false,
    );
    expect(
      ConfirmationConfirmedV1.safeParse({ as: "client", withdrawn: "yes", confirmed_at: AT })
        .success,
    ).toBe(false);
    expect(ConfirmationConfirmedV1.safeParse({ as: "client", confirmed_at: AT }).success).toBe(
      false,
    );
    const pub = {
      as: "client",
      confirmed_at: AT,
      status: "active",
      address_changed_since_confirmation: false,
    };
    expect(PublicConfirmation.safeParse(pub).success).toBe(true);
    for (const over of [{ status: "x" }, { as: "x" }, { confirmed_at: "x" }])
      expect(PublicConfirmation.safeParse({ ...pub, ...over }).success).toBe(false);
  });
});

describe("pre-read at 135cdf25", () => {
  it("the view is always of a VERIFIED, signed version", () => {
    expect(ConfirmationViewV1.safeParse({ ...view, signature_status: "unsigned" }).success).toBe(
      false,
    );
  });

  it("a withdrawal names a confirmation of the list, on its own side", () => {
    const W = "0a1b2c3d-0000-4000-8000-000000000003";
    const first = { ...row, signatures: [], anchors: [] };
    const withdrawal = {
      ...first,
      id: W,
      withdraws: ID,
      confirmed_at: "2026-12-25T00:00:00.000Z",
    };
    expect(listOk([first, withdrawal], state("withdrawn"))).toBe(true);
    expect(listOk([first, { ...withdrawal, withdraws: ID2 }], state("active"))).toBe(false);
    const client = { ...withdrawal, as: "client", channel: "email_link" };
    expect(listOk([first, client], state("withdrawn"))).toBe(false);
  });
});

describe("C13 at 76051215 and C11 (8052214066)", () => {
  it("a withdrawal row says whether the address changed since the confirmation", () => {
    const first = {
      ...row,
      signatures: [],
      anchors: [],
      address_changed_since_confirmation: false,
    };
    const W = "0a1b2c3d-0000-4000-8000-000000000003";
    const client = {
      ...first,
      as: "client",
      channel: "email_link",
    };
    const clientWithdrawal = {
      ...client,
      id: W,
      withdraws: ID,
      confirmed_at: "2026-12-25T00:00:00.000Z",
      address_changed_since_confirmation: true,
    };
    const st = [{ confirmation_id: ID, as: "client", status: "withdrawn" }];
    expect(listOk([client, clientWithdrawal], st)).toBe(true);
    // required, and true only on a client withdrawal
    const noFlag: Record<string, unknown> = { ...first };
    delete noFlag.address_changed_since_confirmation;
    expect(listOk([noFlag], state())).toBe(false);
    expect(listOk([{ ...first, address_changed_since_confirmation: true }], state())).toBe(false);
    const agencyWithdrawal = { ...clientWithdrawal, as: "agency", channel: "session" };
    expect(listOk([first, agencyWithdrawal], state("withdrawn"))).toBe(false);
    const pub = { as: "client", confirmed_at: AT, status: "withdrawn" };
    expect(
      PublicConfirmation.safeParse({ ...pub, address_changed_since_confirmation: true }).success,
    ).toBe(true);
    expect(PublicConfirmation.safeParse(pub).success).toBe(false);
    for (const p of [
      { ...pub, status: "active" },
      { ...pub, as: "agency" },
    ])
      expect(
        PublicConfirmation.safeParse({ ...p, address_changed_since_confirmation: true }).success,
      ).toBe(false);
  });

  it("a signed time is in year 0001 or later", () => {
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
      confirmed_at: "0001-01-01T00:00:00.000Z",
    };
    expect(ConfirmationPayload.safeParse(payload).success).toBe(true);
    const zero = { ...payload, confirmed_at: "0000-01-01T00:00:00.000Z" };
    expect(ConfirmationPayload.safeParse(zero).success).toBe(false);
  });
});
