// Fourth first-user walk (24/12): when the Clients list failed on first opening, its "Try again"
// was LoadFailed's, which sends the focus to the page's heading: out of the open picker, where
// Escape could no longer close it. The first-load retry now keeps the focus in the picker, as the
// later re-read does: on the Clients button while it reads, then the list once it is shown, or
// the new "Try again" if it fails again. Two accounts: A with two clients, B with one.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ClientPicker } from "../src/ClientPicker.js";
import type { Client, ClientsApi } from "../src/clients.js";

afterEach(cleanup);

const ACCOUNTS: Record<"a" | "b", Client[]> = {
  a: [
    { id: "00000000-0000-4000-8000-0000000000a1", name: "Client A1", current: true },
    { id: "00000000-0000-4000-8000-0000000000a2", name: "Client A2", current: false },
  ],
  b: [{ id: "00000000-0000-4000-8000-0000000000b1", name: "Client B1", current: true }],
};

/** The list read answers in turn: each entry fails (false) or gives the account's clients. */
function show(account: "a" | "b", answers: boolean[]) {
  const pending: ((ok: boolean) => void)[] = [];
  const api: ClientsApi = {
    listClients: () =>
      new Promise((resolve, reject) => {
        pending.push((ok) => {
          if (ok) resolve(ACCOUNTS[account]);
          else reject(new Error("offline"));
        });
      }),
    addClient: () => Promise.reject(new Error("unused")),
    switchClient: () => Promise.reject(new Error("unused")),
  };
  render(
    <ClientPicker
      api={api}
      current={ACCOUNTS[account][0]?.id ?? ""}
      onSwitched={() => undefined}
      onUnknown={() => undefined}
      newKey={() => "key-1"}
    />,
  );
  const answer = async () => {
    const next = pending.shift();
    await act(async () => {
      next?.(answers.shift() ?? true);
      await Promise.resolve();
    });
  };
  return { answer };
}
const toggle = () => screen.getByRole("button", { name: "Clients" });
const picker = () => toggle().closest(".client-picker");

describe.each(["a", "b"] as const)("account %s", (account) => {
  it("Try again keeps the focus in the picker, and the list takes it once shown", async () => {
    const { answer } = show(account, [false, true]);
    fireEvent.click(toggle());
    await answer();
    const retry = await screen.findByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    expect(picker()?.contains(document.activeElement)).toBe(true);
    await answer();
    const list =
      account === "a"
        ? screen.getByRole("combobox", { name: "Client" })
        : screen.getByRole("button", { name: "Add a client" });
    expect(document.activeElement).toBe(list);
  });

  it("while it reads again, Escape still closes the picker and gives the focus back", async () => {
    const { answer } = show(account, [false]);
    fireEvent.click(toggle());
    await answer();
    const retry = await screen.findByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle());
  });

  it("closed while it reads, the answer that comes later leaves the focus on the Clients button", async () => {
    const { answer } = show(account, [false, true]);
    fireEvent.click(toggle());
    await answer();
    const retry = await screen.findByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await answer();
    expect(document.activeElement).toBe(toggle());
  });

  it("closed with its own button while it reads, a later answer moves nothing", async () => {
    const { answer } = show(account, [false, true]);
    fireEvent.click(toggle());
    await answer();
    const retry = await screen.findByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    fireEvent.click(toggle());
    await answer();
    expect(document.activeElement).toBe(toggle());
  });

  it("a second failure puts the focus on the new Try again, still in the picker", async () => {
    const { answer } = show(account, [false, false]);
    fireEvent.click(toggle());
    await answer();
    const retry = await screen.findByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    await answer();
    expect(document.activeElement).toBe(await screen.findByRole("button", { name: "Try again" }));
  });
});
