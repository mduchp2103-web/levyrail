// The Clients toggle carries a 16px icon before its word, as every control in the shell does
// (C12, ops #5 8062778384). The icon is hidden from assistive tech, so the button's name stays
// "Clients". Two accounts, each with its own clients.
import { cleanup, render, screen } from "@testing-library/react";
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

describe.each(["a", "b"] as const)("account %s", (account) => {
  it("the toggle shows the clients icon, hidden from assistive tech, and keeps its name", () => {
    const api: ClientsApi = {
      listClients: () => Promise.resolve(ACCOUNTS[account]),
      addClient: (name) => Promise.resolve({ id: "00000000-0000-4000-8000-0000000000c1", name }),
      switchClient: () => Promise.reject(new Error("not used")),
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
    const toggle = screen.getByRole("button", { name: "Clients" });
    const icon = toggle.querySelector(".lr-btn-icon");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.querySelector("svg")).not.toBeNull();
    // The icon comes before the word, as in the kit's buttons.
    expect(toggle.firstElementChild).toBe(icon);
    expect(toggle.textContent).toBe("Clients");
  });
});
