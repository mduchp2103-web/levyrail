// The dashboard UX self-review (#278 7667927629 item 4): Escape closes the open Clients list and
// gives the focus back to its button, as the ☰ menu does. Nothing typed is lost, and nothing is
// closed while a switch or an add is on its way. Two accounts: A with two clients, B with one.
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
    <ClientPicker
      api={api}
      current={ACCOUNTS[account][0]?.id ?? ""}
      onSwitched={() => undefined}
      onUnknown={() => undefined}
      newKey={() => "key-1"}
    />,
  );
}
const toggle = () => screen.getByRole("button", { name: "Clients" });
const escape = () => {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
};
const openList = async () => {
  fireEvent.click(toggle());
  return screen.findByRole("button", { name: "Add a client" });
};

describe.each(["a", "b"] as const)("account %s", (account) => {
  it("Escape closes the open list and gives the focus back to the Clients button", async () => {
    show(account);
    const add = await openList();
    add.focus();
    escape();
    expect(screen.queryByRole("button", { name: "Add a client" })).toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle());
  });

  it("keeps a name being typed: opened again, the form still holds it", async () => {
    show(account);
    fireEvent.click(await openList());
    const name = await screen.findByLabelText("Name of the client");
    fireEvent.change(name, { target: { value: `New ${account}` } });
    escape();
    expect(screen.queryByLabelText("Name of the client")).toBeNull();
    fireEvent.click(toggle());
    expect(screen.getByLabelText<HTMLInputElement>("Name of the client").value).toBe(
      `New ${account}`,
    );
  });

  it("closes nothing while an add is on its way", async () => {
    show(account, { addClient: () => new Promise(() => undefined) });
    fireEvent.click(await openList());
    fireEvent.change(await screen.findByLabelText("Name of the client"), {
      target: { value: "Pending" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Add/ }));
    escape();
    expect(screen.getByLabelText("Name of the client")).toBeTruthy();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });
});

it("Escape with the list closed changes nothing", () => {
  show("a");
  toggle().focus();
  escape();
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggle());
});
