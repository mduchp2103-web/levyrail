// ADR-011c D-w3: the receipt view of a passed WooCommerce read carries the closed line of its type,
// and no other read does. The line follows from the type, so it is never stored, and it is never
// shown beside an unknown or a mismatch, where it would say what was checked when nothing was.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const READ_AT = "2026-12-16T10:00:05Z";
const evidence = (verdict: string, provider = "woocommerce") => ({
  fetched_at: READ_AT,
  provider,
  verdict,
  object_id: verdict === "unknown" ? null : "shop.example.com/refund/9001",
  object_status: null,
  amount_minor: null,
  currency: null,
  created_at: null,
  last_edited_time: null,
  posted_at: null,
  properties_checked: null,
  matched_by: null,
  failed: verdict === "mismatch" ? "amount" : null,
  error: verdict === "unknown" ? "item_not_found" : null,
});
const REFUND_LINE = "WooCommerce recorded a gateway refund; Levyrail did not confirm the payout.";
const PRODUCT_LINE =
  "The product's description, price and images were not checked: only its name, status and store. Its date is the store's own and can be changed there.";

async function show(type: string, result: string, provider?: string) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(ORG_A);
  const api = {
    getActionReceipt: async (id: string): Promise<ActionReceipt> =>
      ({
        ...(await fake.getActionReceipt(id)),
        type,
        verification: {
          planned_checks: ["connector_read"],
          status: result === "pass" ? "VERIFIED" : "UNKNOWN",
          results: [
            {
              result_id: "r1",
              check: "connector_read",
              result,
              checked_at: READ_AT,
              evidence: evidence(result === "pass" ? "pass" : result, provider),
            },
          ],
        },
      }) as ActionReceipt,
  };
  render(<ReceiptPage api={api} id={ACTION_A1} />);
  await screen.findByRole("group", { name: "What the read found" });
}

describe("the closed line of a WooCommerce type (D-w3)", () => {
  it("a passed refund read says what the gateway line does and does not prove", async () => {
    await show("woocommerce.refund_order", "pass");
    expect(screen.getByText(REFUND_LINE)).toBeDefined();
    expect(screen.queryByText(PRODUCT_LINE)).toBeNull();
  });

  it("a passed product read says what was not checked and that its date is the store's own", async () => {
    await show("woocommerce.create_product", "pass");
    expect(screen.getByText(PRODUCT_LINE)).toBeDefined();
    expect(screen.queryByText(REFUND_LINE)).toBeNull();
  });

  it("an unknown or a mismatch carries no such line", async () => {
    for (const result of ["unknown", "fail"]) {
      await show("woocommerce.refund_order", result);
      expect(screen.queryByText(REFUND_LINE), result).toBeNull();
      cleanup();
    }
  });

  it("a read of another type carries no line of this connector", async () => {
    await show("slack.post_message", "pass", "slack");
    expect(screen.queryByText(REFUND_LINE)).toBeNull();
    expect(screen.queryByText(PRODUCT_LINE)).toBeNull();
  });
});
