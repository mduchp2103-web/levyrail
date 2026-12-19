// ADR-020 A2 (#1822): a Shopify undo whose unpublish has no event says so in words on the receipt,
// as an unknown, never as a pass and never as "unrecognised".
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const READ_AT = "2026-12-19T02:00:05Z";
const evidence = {
  fetched_at: READ_AT,
  provider: "shopify",
  verdict: "unknown",
  object_id: null,
  object_status: null,
  amount_minor: null,
  currency: null,
  created_at: null,
  last_edited_time: null,
  posted_at: null,
  properties_checked: null,
  matched_by: null,
  failed: null,
  error: "no_unpublish_event",
};

describe("a Shopify undo with no unpublish event, on the receipt", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("org %s: names Shopify and says no event shows the undo hid the object", async (org, id) => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    const api = {
      getActionReceipt: async (actionId: string): Promise<ActionReceipt> =>
        ({
          ...(await fake.getActionReceipt(actionId)),
          // The words of the read do not depend on the action type (as in the WooCommerce test).
          type: "stripe.refund",
          verification: {
            planned_checks: ["connector_read"],
            status: "UNKNOWN",
            results: [
              {
                result_id: "r1",
                check: "connector_read",
                result: "unknown",
                checked_at: READ_AT,
                evidence,
              },
            ],
          },
        }) as ActionReceipt,
    };
    render(<ReceiptPage api={api} id={id} />);
    const list = await screen.findByRole("group", { name: "What the read found" });
    const line = (term: string) =>
      within(list).queryByText(term, { selector: "dt" })?.nextElementSibling?.textContent ?? null;
    expect(line("Read from")).toBe("Shopify");
    expect(line("Result")).toMatch(
      /no unpublish event was found for this object, so nothing shows that the undo hid it/,
    );
    expect(line("Result")).not.toMatch(/\bpass\b|unrecognised|verified/i);
  });
});
