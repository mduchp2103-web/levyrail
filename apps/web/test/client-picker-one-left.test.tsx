// A switch refused with not_found reads the list again (#1249 review nit at e996f1d7). When that
// list has one client left, the select goes away; the focus it had goes to "Add a client", not to
// <body>. A list that keeps the select keeps the focus on it. Two accounts.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { ClientPicker } from "../src/ClientPicker.js";
import type { Client, ClientsApi } from "../src/clients.js";

afterEach(cleanup);

const c = (id: string, name: string, current: boolean): Client => ({ id, name, current });
const LISTS: Record<"a" | "b", { before: Client[]; one: Client[]; two: Client[] }> = {
  a: {
    before: [
      c("00000000-0000-4000-8000-0000000000a1", "Client A1", true),
      c("00000000-0000-4000-8000-0000000000a2", "Client A2", false),
      c("00000000-0000-4000-8000-0000000000a3", "Client A3", false),
    ],
    one: [c("00000000-0000-4000-8000-0000000000a1", "Client A1", true)],
    two: [
      c("00000000-0000-4000-8000-0000000000a1", "Client A1", true),
      c("00000000-0000-4000-8000-0000000000a3", "Client A3", false),
    ],
  },
  b: {
    before: [
      c("00000000-0000-4000-8000-0000000000b1", "Client B1", true),
      c("00000000-0000-4000-8000-0000000000b2", "Client B2", false),
      c("00000000-0000-4000-8000-0000000000b3", "Client B3", false),
    ],
    one: [c("00000000-0000-4000-8000-0000000000b1", "Client B1", true)],
    two: [
      c("00000000-0000-4000-8000-0000000000b1", "Client B1", true),
      c("00000000-0000-4000-8000-0000000000b3", "Client B3", false),
    ],
  },
};

function show(account: "a" | "b", after: "one" | "two") {
  let n = 0;
  const api: ClientsApi = {
    // The list read again answers a little later, after the refusal is shown.
    listClients: () =>
      ++n === 1
        ? Promise.resolve(LISTS[account].before)
        : new Promise((ok) =>
            setTimeout(() => {
              ok(LISTS[account][after]);
            }, 10),
          ),
    addClient: () => Promise.reject(new TypeError("not used")),
    switchClient: () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
  };
  render(
    <ClientPicker
      api={api}
      current={LISTS[account].before[0]?.id ?? ""}
      onSwitched={() => undefined}
      onUnknown={() => undefined}
      newKey={() => "key-1"}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Clients" }));
}

describe("a client that is gone, chosen from the list", () => {
  it.each(["a", "b"] as const)(
    "account %s, one client left: focus on Add a client",
    async (acc) => {
      show(acc, "one");
      const select = await screen.findByRole("combobox", { name: "Client" });
      select.focus();
      fireEvent.change(select, { target: { value: LISTS[acc].before[1]?.id } });
      await screen.findByText("That client is no longer available.");
      await waitFor(() => {
        expect(screen.queryByRole("combobox", { name: "Client" })).toBeNull();
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add a client" }));
      });
    },
  );

  it.each(["a", "b"] as const)("account %s, two left: focus stays on the list", async (acc) => {
    show(acc, "two");
    const select = await screen.findByRole("combobox", { name: "Client" });
    select.focus();
    fireEvent.change(select, { target: { value: LISTS[acc].before[1]?.id } });
    await screen.findByText("That client is no longer available.");
    await waitFor(() => {
      expect([
        ...screen.getByRole<HTMLSelectElement>("combobox", { name: "Client" }).options,
      ]).toHaveLength(2);
    });
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Client" }));
  });
});
