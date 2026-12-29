// The revoke question's nits (C12 on #2800): a screen reader heard only "Confirm revoke", not what
// revoking does, and Escape did not close it. The question now names its words as its description,
// and Escape keeps the key, as "Keep the key" does: the question goes, the focus returns to the
// page title. Two workspaces, each with its own keys.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

async function ask(org: string, createHangs = false) {
  const fake = createFakeAccountApi(twoAccounts());
  fake.signInAs(org);
  // A create that has not answered yet, from the second one on (C7's nit on #2829).
  let creates = 0;
  const api = createHangs
    ? {
        ...fake,
        createApiKey: (body: Parameters<typeof fake.createApiKey>[0]) =>
          ++creates === 1 ? fake.createApiKey(body) : new Promise<never>(() => undefined),
      }
    : fake;
  render(<ApiKeys api={api} />);
  await screen.findByRole("button", { name: "Create key" });
  fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: `agent-${org}` } });
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  await screen.findByTestId("new-key");
  const revoke = (await screen.findAllByRole("button", { name: /^Revoke/ })).at(-1);
  if (revoke === undefined) throw new Error("no Revoke button");
  fireEvent.click(revoke);
  return screen.findByRole("alertdialog", { name: "Confirm revoke" });
}

describe.each([
  ["a", ORG_A],
  ["b", ORG_B],
])("the revoke question (workspace %s)", (_n, org) => {
  it("is described by its words: which key, and what revoking does", async () => {
    const q = await ask(org);
    const ids = (q.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((s) => s !== "");
    expect(ids.length).toBeGreaterThan(0);
    const said = ids
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .replace(/\s+/g, " ");
    expect(said).toMatch(/^Revoke lr_\S+… \(.+\)\? Requests with this key are refused at once/);
    expect(said).toMatch(/This cannot be undone\.$/);
    expect(said).not.toMatch(/Confirm: revoke|Keep the key/);
  });

  it("Escape keeps the key and returns the focus to the page title", async () => {
    const q = await ask(org);
    fireEvent.keyDown(q, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "API keys" }));
    expect(
      screen.getAllByRole("button", { name: /^Revoke/ }).every((b) => !b.hasAttribute("disabled")),
    ).toBe(true);
  });

  it("Escape from the Confirm button does the same", async () => {
    await ask(org);
    const confirm = screen.getByRole("button", { name: /^Confirm: revoke/ });
    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "API keys" }));
  });

  // C7's nit on #2829: Escape was held while a request was out. Confirm closes the question
  // before its request, so only a create could be out then, and "Keep the key" works during one.
  // Escape now does exactly what that button does.
  it("Escape keeps the key while a create is out, as Keep the key does", async () => {
    const q = await ask(org, true);
    fireEvent.click(screen.getByRole("button", { name: "I have copied it" }));
    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "second" } });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    expect(screen.getByRole("button", { name: "Create key" }).hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(q, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "API keys" }));
  });
});
