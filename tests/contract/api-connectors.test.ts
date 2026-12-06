// The connector-account schemas (docs/api-spec-v1.md §6.6a; docs/debut/f1-connectors-spec.md §5b):
// what a person may send, and that no answer can carry a secret.
import { describe, expect, it } from "vitest";
import {
  ConnectorAccount,
  ConnectorAccountList,
  CreateConnectorAccountRequest,
} from "../../packages/contracts/src/api/index.js";

const ID = "0b9f6c4e-5d2a-4a6e-9c1f-2f6c7a8b9d10";
const stripe = {
  provider: "stripe",
  label: "Main shop",
  secret: "rk_live_abc123",
  read_only_confirmed: true,
};
const shopify = {
  provider: "shopify",
  label: "Shop",
  host: "acme.myshopify.com",
  secret: "shpat_abc",
  read_only_confirmed: true,
};
const without = (o: object, field: string): object =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));
const account = {
  id: ID,
  provider: "stripe",
  label: "Main shop",
  host: null,
  created_at: "2026-12-06T10:00:00.000Z",
  revoked_at: null,
};

describe("CreateConnectorAccountRequest", () => {
  it("accepts the three providers", () => {
    expect(CreateConnectorAccountRequest.safeParse(stripe).success).toBe(true);
    expect(CreateConnectorAccountRequest.safeParse(shopify).success).toBe(true);
    expect(CreateConnectorAccountRequest.safeParse({ ...stripe, provider: "notion" }).success).toBe(
      true,
    );
  });
  it("refuses slack and gmail (the debut), and an unknown field such as an org or a ref", () => {
    for (const provider of ["slack", "gmail", "Stripe", ""])
      expect(CreateConnectorAccountRequest.safeParse({ ...stripe, provider }).success).toBe(false);
    for (const extra of [{ org_id: ID }, { credential_ref: "x" }, { api_key_id: ID }])
      expect(CreateConnectorAccountRequest.safeParse({ ...stripe, ...extra }).success).toBe(false);
  });
  it("needs a shop host exactly for Shopify, in lower case under myshopify.com", () => {
    expect(CreateConnectorAccountRequest.safeParse(without(shopify, "host")).success).toBe(false);
    expect(
      CreateConnectorAccountRequest.safeParse({ ...stripe, host: "a.myshopify.com" }).success,
    ).toBe(false);
    expect(
      CreateConnectorAccountRequest.safeParse({
        ...shopify,
        host: `${"a".repeat(60)}.myshopify.com`,
      }).success,
    ).toBe(true);
    for (const host of [
      "evil.example",
      "Acme.myshopify.com",
      "a.myshopify.com.evil.example",
      "https://a.myshopify.com",
      "a b.myshopify.com",
      "-a.myshopify.com",
    ])
      expect(CreateConnectorAccountRequest.safeParse({ ...shopify, host }).success, host).toBe(
        false,
      );
  });
  it("bounds the secret: visible ASCII only, 1 to 4096 characters", () => {
    expect(
      CreateConnectorAccountRequest.safeParse({ ...stripe, secret: "a".repeat(4096) }).success,
    ).toBe(true);
    for (const secret of [
      "",
      "a".repeat(4097),
      "a b",
      "a\nb",
      "a\r\nb",
      "a\tb",
      "a\u0000b",
      "clé",
      " leading",
    ])
      expect(
        CreateConnectorAccountRequest.safeParse({ ...stripe, secret }).success,
        JSON.stringify(secret),
      ).toBe(false);
  });
  it("bounds the label: 1 to 80 characters, no control character", () => {
    expect(
      CreateConnectorAccountRequest.safeParse({ ...stripe, label: "é".repeat(80) }).success,
    ).toBe(true);
    for (const label of ["", "a".repeat(81), "a\nb", "a‮b", "a\u0000b"])
      expect(
        CreateConnectorAccountRequest.safeParse({ ...stripe, label }).success,
        JSON.stringify(label),
      ).toBe(false);
  });
  it("needs the read-only statement as a boolean (false is answered 422 by the route)", () => {
    expect(
      CreateConnectorAccountRequest.safeParse(without(stripe, "read_only_confirmed")).success,
    ).toBe(false);
    expect(
      CreateConnectorAccountRequest.safeParse({ ...stripe, read_only_confirmed: false }).success,
    ).toBe(true);
    for (const v of ["true", 1, null])
      expect(
        CreateConnectorAccountRequest.safeParse({ ...stripe, read_only_confirmed: v }).success,
      ).toBe(false);
  });
});

describe("ConnectorAccount (an answer)", () => {
  it("is exactly the six fields and refuses a secret, a ref or a ciphertext", () => {
    expect(ConnectorAccount.safeParse(account).success).toBe(true);
    expect(
      ConnectorAccount.safeParse({
        ...account,
        host: "a.myshopify.com",
        revoked_at: "2026-12-06T11:00:00.000Z",
      }).success,
    ).toBe(true);
    for (const extra of [
      { secret: "rk_x" },
      { credential_ref: "r" },
      { ciphertext: "c" },
      { org_id: ID },
    ])
      expect(ConnectorAccount.safeParse({ ...account, ...extra }).success).toBe(false);
  });
  it("keeps provider an open string and requires the dates", () => {
    expect(ConnectorAccount.safeParse({ ...account, provider: "slack" }).success).toBe(true);
    expect(ConnectorAccount.safeParse({ ...account, created_at: "yesterday" }).success).toBe(false);
    expect(ConnectorAccount.safeParse(without(account, "revoked_at")).success).toBe(false);
  });
  it("the list holds at most 100 and says whether there are more", () => {
    expect(ConnectorAccountList.safeParse({ data: [account], more: false }).success).toBe(true);
    expect(
      ConnectorAccountList.safeParse({ data: Array(101).fill(account), more: true }).success,
    ).toBe(false);
    expect(ConnectorAccountList.safeParse({ data: [] }).success).toBe(false);
  });
});
