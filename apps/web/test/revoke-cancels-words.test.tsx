// ADR-005 §19: revoking a key also cancels the actions it proposed that have not started. The
// confirm question says so (C9's words, 8147610563 point 4), in the same release as the route.
// Two workspaces, each with its own key.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

describe.each([
  ["a", ORG_A],
  ["b", ORG_B],
])("the revoke question (workspace %s)", (n, org) => {
  it("says the key's actions that have not started are cancelled", async () => {
    const api = createFakeAccountApi(twoAccounts());
    api.signInAs(org);
    render(<ApiKeys api={api} />);
    await screen.findByRole("button", { name: "Create key" });
    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: `agent-${n}` } });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    await screen.findByTestId("new-key");
    const revoke = (await screen.findAllByRole("button", { name: /^Revoke/ }))[0];
    if (revoke === undefined) throw new Error("no Revoke button");
    fireEvent.click(revoke);
    const q = await screen.findByRole("alertdialog", { name: "Confirm revoke" });
    expect(q.textContent.replace(/\s+/g, " ")).toMatch(
      /\? Requests with this key are refused at once, and its actions that have not started are cancelled\. This cannot be undone\. Confirm: revoke /,
    );
  });
});
