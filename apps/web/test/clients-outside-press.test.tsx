// C12 S1 on #2008: laid over the page, the open Clients panel closes on a press outside it, as a
// popover does, and the focus stays where the press left it. A press inside keeps it open, and
// nothing closes while an add is on its way. Two accounts: A with two clients, B with one.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

function show(account: "a" | "b", over: Partial<ClientsApi> = {}) {
  const api: ClientsApi = {
    listClients: () => Promise.resolve(ACCOUNTS[account]),
    addClient: () => Promise.reject(new Error("unused")),
    switchClient: () => Promise.reject(new Error("unused")),
    ...over,
  };
  render(
    <main>
      <p>The page</p>
      <ClientPicker
        api={api}
        current={ACCOUNTS[account][0]?.id ?? ""}
        onSwitched={() => undefined}
        onUnknown={() => undefined}
        newKey={() => "key-1"}
      />
    </main>,
  );
}
const toggle = () => screen.getByRole("button", { name: "Clients" });
const openList = async () => {
  fireEvent.click(toggle());
  return screen.findByRole("button", { name: "Add a client" });
};

describe.each(["a", "b"] as const)("account %s", (account) => {
  it("a press outside closes the open panel and leaves the focus alone", async () => {
    show(account);
    await openList();
    const page = screen.getByText("The page");
    fireEvent.pointerDown(page);
    expect(screen.queryByRole("button", { name: "Add a client" })).toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).not.toBe(toggle());
  });

  it("a press inside keeps it open", async () => {
    show(account);
    const add = await openList();
    fireEvent.pointerDown(add);
    expect(screen.getByRole("button", { name: "Add a client" })).toBeTruthy();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });

  it("closes nothing while an add is on its way", async () => {
    show(account, { addClient: () => new Promise(() => undefined) });
    fireEvent.click(await openList());
    fireEvent.change(await screen.findByLabelText("Name of the client"), {
      target: { value: "Pending" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Add/ }));
    fireEvent.pointerDown(screen.getByText("The page"));
    expect(screen.getByLabelText("Name of the client")).toBeTruthy();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });
});
