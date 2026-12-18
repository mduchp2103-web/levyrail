// Issue #1688: an account answer carries every host the database accepts. The largest bound is
// Search Console's (2048 bytes, migration 0085); a WooCommerce store host may be 200 (0142).
import { describe, expect, it } from "vitest";
import { CONNECTOR_ACCOUNT_HOST_MAX, ConnectorAccount } from "../../packages/contracts/src/api/index.js";

const account = {
  id: "00000000-0000-4000-8000-000000000001",
  provider: "woocommerce",
  label: "Store",
  host: "shop.example.com",
  created_at: "2026-12-18T07:00:00.000Z",
  revoked_at: null,
};

describe("ConnectorAccount host bound (#1688)", () => {
  it("is the largest host a provider stores", () => {
    expect(CONNECTOR_ACCOUNT_HOST_MAX).toBe(2048);
  });

  it("answers a 200-character store host and a 2048-character Search Console property", () => {
    const store = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.example`;
    expect(store.length).toBeGreaterThan(80);
    expect(ConnectorAccount.safeParse({ ...account, host: store }).success).toBe(true);
    const property = `https://example.com/${"p".repeat(2048 - "https://example.com/".length - 1)}/`;
    expect(property.length).toBe(2048);
    expect(
      ConnectorAccount.safeParse({ ...account, provider: "search_console", host: property })
        .success,
    ).toBe(true);
  });

  it("still refuses a host beyond the bound", () => {
    expect(ConnectorAccount.safeParse({ ...account, host: "h".repeat(2049) }).success).toBe(false);
  });
});
