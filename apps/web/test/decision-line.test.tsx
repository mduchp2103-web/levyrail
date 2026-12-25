// Walk 10, finding 6: after a decision the action page read "approve by dev at just now". It now
// reads as a sentence, "Approved by Anna, just now" or "Rejected by Anna, 5 minutes ago" (C9's
// words, ops 8032749203), and the receipt names the decision the same way. Two workspaces.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** Both workspaces, each first action with content, so the page can show Approve and Reject. */
function fakeFor(org: string) {
  const orgs = twoOrgs();
  for (const o of orgs) Object.assign(o.actions[0] ?? {}, { content: { title: "Hello" } });
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  return fake;
}

const decisionLine = async () =>
  (await screen.findByText("Decision", { selector: "dt" })).nextElementSibling?.textContent ?? "";

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("the decision line in workspace %s", (org, action) => {
  it.each([
    ["Approve this version", /^Approved by [^,]+, \S/],
    ["Reject", /^Rejected by [^,]+, \S/],
  ] as const)("%s → a sentence, never the raw word and 'at'", async (button, line) => {
    const fake = fakeFor(org);
    render(<ActionDetail api={fake} id={action} />);
    fireEvent.click(await screen.findByRole("button", { name: button }));
    // Reject may ask first (walk 6, W6-1); confirm it if it does.
    const confirm = screen.queryByRole("button", { name: "Confirm: reject" });
    if (confirm !== null) fireEvent.click(confirm);
    await screen.findByText(button === "Reject" ? "Rejected." : "Approved.");
    const text = await decisionLine();
    expect(text).toMatch(line);
    expect(text).not.toMatch(/^(approve|reject) by| at /);
  });

  it("the receipt names the decision the same way", async () => {
    const fake = fakeFor(org);
    render(<ActionDetail api={fake} id={action} />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve this version" }));
    await screen.findByText("Approved.");
    cleanup();
    render(<ReceiptPage api={fake} id={action} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).toMatch(/Approved by [^,]+ at /);
    expect(document.body.textContent).not.toMatch(/\bapprove by /);
  });
});
