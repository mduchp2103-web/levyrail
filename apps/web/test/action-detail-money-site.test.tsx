import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, SITE_A, twoOrgs } from "./fixtures.js";

/**
 * Audit R10-F1: the approval page showed money as a raw micro-unit integer ("2500000000"), where
 * 25.00 and 2,500.00 differ by two zeros. It now says the amount and the estimate in money, with
 * their currency, above the exact content. R10-F2: a WordPress publish named its site only by
 * UUID; the host the receipt carries now comes first. Two orgs, each with its own figures.
 */
afterEach(cleanup);

const generic = (amount: string, estimate: unknown) => ({
  schema: "levyrail.action.v1",
  action_type: "stripe.refund",
  execution_mode: "delegated",
  agent_id: "00000000-0000-4000-8000-0000000000e1",
  payload_schema: "stripe.refund.v1",
  payload: { payment_intent: "pi_123", amount: { amount_micros: amount, currency: "EUR" } },
  target: { host: "api.stripe.com", url: "https://api.stripe.com/v1/refunds" },
  estimate,
  expires_at: "2026-12-30T00:00:00Z",
});

function setup(org: string, content: unknown, cms = false) {
  const orgs = twoOrgs();
  const a = orgs[org === ORG_A ? 0 : 1]?.actions[0];
  if (a === undefined) throw new Error("no action");
  Object.assign(a, { content });
  if (!cms) a.status = { ...a.status, type: "stripe.refund", site_id: null, post_id: null };
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  return fake;
}
const term = (name: string) =>
  screen.queryByText(name, { selector: "dt" })?.nextElementSibling?.textContent;

describe("R10-F1: money on the approval page reads as money", () => {
  it("org A: a refund of 2,500 EUR with a 0.01 EUR estimate", async () => {
    const api = setup(
      ORG_A,
      generic("2500000000", {
        state: "known",
        amount_micros: "10000",
        currency: "EUR",
        basis: "customer_estimate",
      }),
    );
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Amount", { selector: "dt" });
    expect(term("Amount")).toBe("2500.00 EUR");
    expect(term("Estimate")).toBe("0.01 EUR");
  });

  it("org B: its own refund of 25 EUR; nothing of org A's", async () => {
    const api = setup(
      ORG_B,
      generic("25000000", {
        state: "known",
        amount_micros: "500000",
        currency: "EUR",
        basis: "server_cap",
      }),
    );
    render(<ActionDetail api={api} id={ACTION_B1} />);
    await screen.findByText("Amount", { selector: "dt" });
    expect(term("Amount")).toBe("25.00 EUR");
    expect(term("Estimate")).toBe("0.50 EUR");
    expect(document.body.textContent).not.toContain("2500.00");
  });

  it("an estimate that is not applicable says so, never 0; an unreadable amount is not invented", async () => {
    const api = setup(ORG_A, generic("12.5", { state: "not_applicable", note: "read only" }));
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Estimate", { selector: "dt" });
    expect(term("Estimate")).toBe("not applicable");
    expect(term("Amount")).toBeUndefined();
  });
});

describe("R10-F2: a WordPress publish names its site by host first", () => {
  const withHost = (api: FakeApi, host: string): FakeApi => ({
    ...api,
    getActionReceipt: async (id) => {
      const r = await api.getActionReceipt(id);
      return r.target.kind === "cms_post" ? { ...r, target: { ...r.target, host } } : r;
    },
  });

  it("org A: the host, then the site id", async () => {
    const api = withHost(setup(ORG_A, { title: "Hours", content: "Open" }, true), "shop-a.example");
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Site id", { selector: "dt" });
    expect(term("Site")).toBe("shop-a.example");
    expect(term("Site id")).toBe(SITE_A);
  });

  it("no public host: the site id alone, as before", async () => {
    const api = setup(ORG_A, { title: "Hours", content: "Open" }, true);
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("Hours");
    expect(term("Site")).toBe(SITE_A);
    expect(term("Site id")).toBeUndefined();
  });
});
