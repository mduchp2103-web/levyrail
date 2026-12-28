// R10-F7 (C12, round 3, row 32): "Send a confirmation link" sent the e-mail in one tap, without
// saying where it goes. The dashboard does not know the client's address (the server keeps it), so
// the first tap now asks first, in one line: the link goes by e-mail to the address the agency
// registered for this client. "Send the link" sends it once; "Cancel" sends nothing. The safe
// button takes the focus, so the second click of a double click cannot send. Two workspaces.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { Confirmations } from "../src/Confirmations.js";
import type { ConfirmationsApi } from "../src/confirmations.js";
import { ACTION_A1, ACTION_B1 } from "./fixtures.js";

afterEach(cleanup);

const ASK =
  "Send the link by e-mail to the address the agency registered for this client? It is valid for 7 days.";

function fake(mine: string) {
  const sent: string[] = [];
  const api: ConfirmationsApi = {
    listConfirmations: (id) =>
      id === mine
        ? Promise.resolve({ data: [], state: [] })
        : Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
    confirmAsAgency: () => Promise.reject(new Error("not in this test")),
    withdrawConfirmation: () => Promise.reject(new Error("not in this test")),
    requestConfirmationLink: (id) => {
      sent.push(id);
      return Promise.resolve({
        id: "00000000-0000-4000-8000-0000000000c1",
        receipt_kind: "action",
        receipt_id: id,
        status: "open",
        created_at: "2027-01-18T10:05:00Z",
        expires_at: "2027-01-25T10:05:00Z",
      });
    },
  };
  return { api, sent };
}

async function card(api: ConfirmationsApi, actionId: string) {
  render(<Confirmations api={api} actionId={actionId} currentVersion={1} />);
  const region = await screen.findByRole("region", { name: "Confirmations" });
  await within(region).findByRole("heading", { name: "Agency" });
  return region;
}

describe.each([
  ["a", ACTION_A1],
  ["b", ACTION_B1],
])("the client's link (workspace %s)", (_org, action) => {
  it("the first tap asks where the link goes, and sends nothing yet", async () => {
    const { api, sent } = fake(action);
    const region = await card(api, action);
    fireEvent.click(within(region).getByRole("button", { name: "Send a confirmation link" }));
    const ask = within(region).getByRole("alertdialog");
    expect(ask.textContent).toContain(ASK);
    expect(document.activeElement?.textContent).toBe("Cancel");
    expect(sent).toEqual([]);
  });

  it("Send the link sends it once", async () => {
    const { api, sent } = fake(action);
    const region = await card(api, action);
    fireEvent.click(within(region).getByRole("button", { name: "Send a confirmation link" }));
    fireEvent.click(within(region).getByRole("button", { name: "Send the link" }));
    await within(region).findByText("Link sent");
    expect(sent).toEqual([action]);
    expect(within(region).queryByRole("alertdialog")).toBeNull();
  });

  it("Cancel sends nothing and gives the focus back to the first button", async () => {
    const { api, sent } = fake(action);
    const region = await card(api, action);
    const first = within(region).getByRole("button", { name: "Send a confirmation link" });
    fireEvent.click(first);
    fireEvent.click(within(region).getByRole("button", { name: "Cancel" }));
    expect(within(region).queryByRole("alertdialog")).toBeNull();
    await waitFor(() => {
      expect(document.activeElement?.textContent).toContain("Send a confirmation link");
    });
    expect(sent).toEqual([]);
  });

  it("a second click on the first button does not send", async () => {
    const { api, sent } = fake(action);
    const region = await card(api, action);
    const first = within(region).getByRole("button", { name: "Send a confirmation link" });
    fireEvent.click(first);
    fireEvent.click(first);
    expect(sent).toEqual([]);
    expect(within(region).getAllByRole("alertdialog")).toHaveLength(1);
  });
});
