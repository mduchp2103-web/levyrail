// ADR-005 §19: revoking an agent key also cancels the actions it proposed that have not started,
// as far as one request can. The confirm question says so for an agent key, and asks to check the
// Actions list; a human key proposes nothing, so its question is unchanged (independent review).
// Two workspaces, each with its own keys.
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
    const revoke = (await screen.findAllByRole("button", { name: /^Revoke/ })).at(-1);
    if (revoke === undefined) throw new Error("no Revoke button");
    fireEvent.click(revoke);
    const q = await screen.findByRole("alertdialog", { name: "Confirm revoke" });
    expect(q.textContent.replace(/\s+/g, " ")).toContain(
      "? Requests with this key are refused at once, and the actions it proposed that have not started are cancelled. Check the Actions list afterwards. This cannot be undone. Confirm: revoke ",
    );
  });

  it("a human key's question promises no cancel", async () => {
    const api = createFakeAccountApi(twoAccounts());
    api.signInAs(org);
    render(<ApiKeys api={api} />);
    await screen.findByRole("button", { name: "Create key" });
    fireEvent.change(screen.getByRole("combobox", { name: /kind/i }), {
      target: { value: "human" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    await screen.findByTestId("new-key");
    const revoke = (await screen.findAllByRole("button", { name: /^Revoke/ })).at(-1);
    if (revoke === undefined) throw new Error("no Revoke button");
    fireEvent.click(revoke);
    const q = await screen.findByRole("alertdialog", { name: "Confirm revoke" });
    const text = q.textContent.replace(/\s+/g, " ");
    expect(text).toContain(
      "(human key)? Requests with this key are refused at once. This cannot be undone. Confirm: revoke ",
    );
    expect(text).not.toMatch(/cancelled|Actions list/);
  });
});
