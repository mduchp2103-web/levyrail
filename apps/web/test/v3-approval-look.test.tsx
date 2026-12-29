import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, HASH_A, HASH_B, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * Web v3, the approval page's look (C12's approval.html, C9's words 8102049125): the facts
 * a person decides on come first (the amount grouped, where it goes, by when to approve), then
 * why it waits, then the exact content; the decision bar names the version Approve binds to.
 * Only what the API serves: no fact is invented. Two orgs, each with its own figures.
 */
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
beforeEach(() => {
  // Only the clock: the fake API's promises still run.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-23T23:42:00Z"));
});

const refund = (amount: string, host: string) => ({
  schema: "levyrail.action.v1",
  action_type: "stripe.refund",
  execution_mode: "delegated",
  agent_id: "00000000-0000-4000-8000-0000000000e1",
  payload_schema: "stripe.refund.v1",
  payload: { payment_intent: "pi_123", amount: { amount_micros: amount, currency: "EUR" } },
  target: { host },
  estimate: { state: "known", amount_micros: "10000", currency: "EUR", basis: "customer_estimate" },
  expires_at: "2026-12-24T00:00:00Z",
});

function setup(org: string, amount: string, host: string) {
  const orgs = twoOrgs();
  const a = orgs[org === ORG_A ? 0 : 1]?.actions[0];
  if (a === undefined) throw new Error("no action");
  Object.assign(a, { content: refund(amount, host), target: { host } });
  a.status = {
    ...a.status,
    type: "stripe.refund",
    site_id: null,
    post_id: null,
    expires_at: "2026-12-24T00:00:00Z",
  };
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  return fake;
}

const facts = () => screen.getByTestId("approval-facts");
const fact = (name: string) =>
  within(facts()).queryByText(name, { selector: "dt" })?.nextElementSibling?.textContent;

describe("v3 approval page: the facts first, the bar names the version", () => {
  it("org A: amount grouped, where it goes, by when, before the exact content", async () => {
    render(<ActionDetail api={setup(ORG_A, "2500000000", "api.stripe.com")} id={ACTION_A1} />);
    await screen.findByTestId("approval-facts");
    expect(fact("Amount")).toBe("2,500.00 EUR");
    expect(fact("Estimate")).toBe("0.01 EUR");
    expect(fact("Goes to")).toBe("api.stripe.com");
    expect(fact("Approve by")).toBe("24 Dec 00:00 UTC · 18 min left");
    // Before the exact content in reading order.
    const content = screen.getByRole("heading", { name: "Proposed by the agent" });
    expect(
      facts().compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("org B: its own figures; nothing of org A's", async () => {
    render(<ActionDetail api={setup(ORG_B, "25000000", "api.example.net")} id={ACTION_B1} />);
    await screen.findByTestId("approval-facts");
    expect(fact("Amount")).toBe("25.00 EUR");
    expect(fact("Goes to")).toBe("api.example.net");
    expect(document.body.textContent).not.toContain("2,500.00");
    expect(document.body.textContent).not.toContain("api.stripe.com");
  });

  it("why it waits, in the receipt's own terms", async () => {
    render(<ActionDetail api={setup(ORG_A, "2500000000", "api.stripe.com")} id={ACTION_A1} />);
    const why = await screen.findByRole("list", { name: "Why it waits" });
    expect(why.textContent).toBe("No policy is set, so every action waits for a person.");
  });

  it("the decision bar names the version Approve binds to, and holds the decisions", async () => {
    render(<ActionDetail api={setup(ORG_A, "2500000000", "api.stripe.com")} id={ACTION_A1} />);
    const bar = await screen.findByRole("group", { name: "Decision" });
    expect(within(bar).getByTestId("bar-version").textContent).toBe(
      `Approves version ${HASH_A.slice(0, 4)}…${HASH_A.slice(-4)}`,
    );
    expect(within(bar).getByRole("button", { name: "Approve this version" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Reject" })).toBeTruthy();
    // Cancel is rare: outside the bar, never beside Approve; the hint sits under the facts, once
    // (C12 8103041273).
    expect(within(bar).queryByRole("button", { name: "Cancel this action" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel this action" })).toBeTruthy();
    expect(within(bar).queryByText(/^Approve lets/)).toBeNull();
    expect(screen.getAllByText(/^Approve lets/)).toHaveLength(1);
    // The full hash stays in the facts of the action, as before.
    expect(screen.getByTestId("snapshot-hash").textContent).toBe(HASH_A);
    expect(document.body.textContent).not.toContain(HASH_B);
  });

  it("a decided action: no 'Approve by', no 'Why it waits', no bar", async () => {
    const fake = setup(ORG_A, "2500000000", "api.stripe.com");
    await fake.decideApproval(ACTION_A1, { decision: "reject", snapshot_hash: HASH_A });
    render(<ActionDetail api={fake} id={ACTION_A1} />);
    await screen.findByTestId("approval-facts");
    expect(fact("Amount")).toBe("2,500.00 EUR");
    expect(fact("Approve by")).toBeUndefined();
    expect(screen.queryByRole("list", { name: "Why it waits" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Decision" })).toBeNull();
  });
});
