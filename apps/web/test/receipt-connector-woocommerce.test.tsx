// ADR-011c: the receipt of a WooCommerce read says "WooCommerce" and what a clock_skew means, not the raw values.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const READ_AT = "2026-12-16T10:00:05Z";
const evidence = {
  fetched_at: READ_AT,
  provider: "woocommerce",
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
  error: "clock_skew",
};

describe("a WooCommerce read on the receipt", () => {
  it("names WooCommerce and says the object's time cannot be trusted", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_A);
    const api = {
      getActionReceipt: async (id: string): Promise<ActionReceipt> =>
        ({
          ...(await fake.getActionReceipt(id)),
          // On purpose: the type rows of the two woocommerce types land with their adapters; this test
          // is about the words of the read, which do not depend on the action type.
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
    render(<ReceiptPage api={api} id={ACTION_A1} />);
    const list = await screen.findByRole("group", { name: "What the read found" });
    const line = (term: string) =>
      within(list).queryByText(term, { selector: "dt" })?.nextElementSibling?.textContent ?? null;
    expect(line("Read from")).toBe("WooCommerce");
    expect(line("Result")).toMatch(/too far apart to trust the object's time/);
    expect(line("Result")).not.toMatch(/\bpass\b|unrecognised/i);
  });
});
