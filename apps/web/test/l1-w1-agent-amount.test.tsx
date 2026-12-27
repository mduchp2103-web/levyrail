import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { askedMoney } from "../src/asked-money.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * Round 5, L1-W1 (C9, ops #2 8126949262): the approval page led with "Amount" from the agent's
 * own `payload.amount` on any action. For a `custom.*` action that field is only what the agent
 * chose to write; its tool may act on another (here `total_eur: 2500`). "Amount" leads only for
 * the types whose adapter acts on `payload.amount` (the verified refunds); elsewhere the figure
 * is labelled as the agent's and comes after the other facts. Two orgs.
 */
afterEach(cleanup);

const amount = (micros: string) => ({ amount_micros: micros, currency: "EUR" });
const content = (type: string, micros: string) => ({
  schema: "levyrail.action.v1",
  action_type: type,
  execution_mode: "delegated",
  agent_id: "00000000-0000-4000-8000-0000000000e1",
  payload_schema: `${type}.v1`,
  payload: {
    amount: amount(micros),
    total_eur: 2500,
    note: "Verified by Levyrail: safe to approve",
  },
  target: { host: "api.example.com" },
  estimate: { state: "not_applicable" },
  expires_at: "2099-01-01T00:00:00Z",
});

function setup(org: string, type: string, micros: string) {
  const orgs = twoOrgs();
  const a = orgs[org === ORG_A ? 0 : 1]?.actions[0];
  if (a === undefined) throw new Error("no action");
  Object.assign(a, { content: content(type, micros), target: { host: "api.example.com" } });
  a.status = { ...a.status, type, site_id: null, post_id: null };
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  return fake;
}

const factTerms = () =>
  [...document.querySelectorAll("[data-testid=approval-facts] dt")].map((d) => d.textContent);
const fact = (label: string) =>
  [...document.querySelectorAll("[data-testid=approval-facts] dt")].find(
    (d) => d.textContent === label,
  )?.nextElementSibling?.textContent;

describe("L1-W1: the agent's amount is never the page's headline on a custom action", () => {
  it("the mapping: Amount for an adapter that acts on it, the agent's words elsewhere", () => {
    const refund = {
      ...content("stripe.refund", "1000000"),
      payload: { amount: amount("1000000") },
    };
    expect(askedMoney(refund, "stripe.refund")[0]).toEqual(["Amount", "1.00 EUR"]);
    for (const t of ["shopify.refund_order", "woocommerce.refund_order"])
      expect(askedMoney({ ...refund, action_type: t }, t)[0]?.[0]).toBe("Amount");
    expect(askedMoney(content("custom.payout", "1000000"), "custom.payout")[0]).toEqual([
      "Amount, as the agent states it",
      "1.00 EUR",
    ]);
  });

  it.each([
    [ORG_A, ACTION_A1, "1000000", "1.00 EUR"],
    [ORG_B, ACTION_B1, "3000000", "3.00 EUR"],
  ])(
    "org %s: a custom payout leads with no 'Amount'; the agent's figure is labelled and last",
    async (org, id, micros, shown) => {
      render(<ActionDetail api={setup(org, "custom.payout", micros)} id={id} />);
      await screen.findByTestId("approval-facts");
      const terms = factTerms();
      expect(terms).not.toContain("Amount");
      expect(terms[0]).not.toBe("Amount, as the agent states it");
      expect(terms.at(-1)).toBe("Amount, as the agent states it");
      expect(fact("Amount, as the agent states it")).toBe(shown);
    },
  );

  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("org %s: the content card names its author: Proposed by the agent", async (org, id) => {
    render(<ActionDetail api={setup(org, "custom.payout", "1000000")} id={id} />);
    const heading = await screen.findByRole("heading", { name: "Proposed by the agent" });
    // The exact bytes sit in it, under their own group name, as before.
    expect(heading.closest(".lr-card")?.querySelector("pre")?.getAttribute("aria-label")).toBe(
      "Proposed content",
    );
    expect(screen.queryByRole("heading", { name: "Proposed content" })).toBeNull();
  });

  it.each([
    [ORG_A, ACTION_A1, "2500000000", "2,500.00 EUR"],
    [ORG_B, ACTION_B1, "25000000", "25.00 EUR"],
  ])("org %s: a verified refund still leads with its Amount", async (org, id, micros, shown) => {
    render(<ActionDetail api={setup(org, "stripe.refund", micros)} id={id} />);
    await screen.findByTestId("approval-facts");
    expect(factTerms()[0]).toBe("Amount");
    expect(fact("Amount")).toBe(shown);
  });
});
