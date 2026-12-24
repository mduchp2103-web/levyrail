// C12 on #2132: Escape closes an alert dialog. The action page's two questions, "Reject this
// version?" and "Cancel this action?", now close on Escape exactly as their safe button does: nothing
// is sent, the question goes, and the button that opened it takes the focus back. Two workspaces.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

function setup(org: string) {
  const orgs = twoOrgs();
  for (const o of orgs) Object.assign(o.actions[0] ?? {}, { content: { title: "Hello" } });
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  const sent: string[] = [];
  const api: FakeApi = {
    ...fake,
    decideApproval: (id, body) => {
      sent.push(`decide ${body.decision}`);
      return fake.decideApproval(id, body);
    },
    cancelAction: (id, reason) => {
      sent.push("cancel");
      return fake.cancelAction(id, reason);
    },
  };
  return { api, sent };
}
const button = (name: string) => screen.getByRole("button", { name });

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("workspace %s", (org, action) => {
  it.each([
    ["Reject", "Confirm reject"],
    ["Cancel this action", "Confirm cancel"],
  ])("Escape in the %s question sends nothing and gives the focus back", async (opener, label) => {
    const { api, sent } = setup(org);
    render(<ActionDetail api={api} id={action} />);
    fireEvent.click(await screen.findByRole("button", { name: opener }));
    const question = screen.getByRole("alertdialog", { name: label });
    fireEvent.keyDown(document.activeElement ?? question, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent).toEqual([]);
    expect(document.activeElement).toBe(button(opener));
  });

  it("another key leaves the question open", async () => {
    const { api } = setup(org);
    render(<ActionDetail api={api} id={action} />);
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Enter" });
    expect(screen.getByRole("alertdialog", { name: "Confirm reject" })).toBeTruthy();
  });
});
