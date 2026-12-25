// Walk 6, W6-1: Reject asks first, as Cancel does. The first click only opens the question and
// sends nothing; "Keep reviewing" sends nothing and gives the focus back to Reject; "Confirm:
// reject" sends one decision with the displayed hash. Two orgs, each on its own action and hash.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import type { FakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, HASH_A, HASH_B, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe.each([
  [ORG_A, ACTION_A1, HASH_A, 0],
  [ORG_B, ACTION_B1, HASH_B, 1],
])("Reject on the action page, org %s", (org, id, hash, index) => {
  function setup() {
    const orgs = twoOrgs();
    Object.assign(orgs[index]?.actions[0] ?? {}, { content: { title: "Winter opening hours" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(org);
    const sent: { decision: string; snapshot_hash: string }[] = [];
    const api: FakeApi = {
      ...fake,
      decideApproval: (actionId, body) => {
        sent.push(body);
        return fake.decideApproval(actionId, body);
      },
    };
    render(<ActionDetail api={api} id={id} />);
    return sent;
  }
  const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

  it("the first click only asks; Approve and Reject wait; the safe answer has the focus", async () => {
    const sent = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    expect(sent).toEqual([]);
    const dialog = screen.getByRole("alertdialog", { name: "Confirm reject" });
    expect(dialog.textContent).toMatch(/Reject this version\?/);
    expect(button("Approve this version").disabled).toBe(true);
    expect(button("Reject").disabled).toBe(true);
    expect(document.activeElement).toBe(button("Keep reviewing"));
  });

  it("Keep reviewing sends nothing, enables both buttons again and gives the focus back to Reject", async () => {
    const sent = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    fireEvent.click(button("Keep reviewing"));
    expect(sent).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(button("Reject").disabled).toBe(false);
    expect(button("Approve this version").disabled).toBe(false);
    expect(document.activeElement).toBe(button("Reject"));
  });

  it("Confirm: reject sends one decision with this action's hash", async () => {
    const sent = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    fireEvent.click(button("Confirm: reject"));
    await screen.findByText("Rejected.");
    expect(sent).toEqual([{ decision: "reject", snapshot_hash: hash }]);
  });
});
