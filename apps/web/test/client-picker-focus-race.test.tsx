// The picker's "Read the list again" keeps the focus in the picker even when React still has the
// effects of an earlier render to run when the button is pressed (main red at 885cedcc, #278
// 7613407411). The earlier render here is the failed read that showed the button: it is applied
// outside `act`, and the button is pressed as soon as it is on the page, before those effects ran.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ClientPicker } from "../src/ClientPicker.js";
import type { Client, ClientsApi } from "../src/clients.js";

const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
afterEach(() => {
  env.IS_REACT_ACT_ENVIRONMENT = true;
  cleanup();
});

const A1 = "00000000-0000-4000-8000-0000000000a1";
const A2 = "00000000-0000-4000-8000-0000000000a2";
const B1 = "00000000-0000-4000-8000-0000000000b1";
const B2 = "00000000-0000-4000-8000-0000000000b2";
const LISTS: Record<"a" | "b", Client[]> = {
  a: [
    { id: A1, name: "Client A1", current: true },
    { id: A2, name: "Client A2", current: false },
  ],
  b: [
    { id: B1, name: "Client B1", current: true },
    { id: B2, name: "Client B2", current: false },
  ],
};

/** Resolves with the element as soon as it is on the page: in a microtask, not a later task. */
function appears(find: () => HTMLElement | null): Promise<HTMLElement> {
  return new Promise((done) => {
    const now = find();
    if (now !== null) {
      done(now);
      return;
    }
    const watch = new MutationObserver(() => {
      const el = find();
      if (el !== null) {
        watch.disconnect();
        done(el);
      }
    });
    watch.observe(document.body, { childList: true, subtree: true, attributes: true });
  });
}

describe("reading the list again while React has effects left to run", () => {
  it.each(["a", "b"] as const)("account %s: the focus goes to the list", async (account) => {
    let n = 0;
    let fail: (why: unknown) => void = () => undefined;
    const api: ClientsApi = {
      listClients: () =>
        ++n === 2
          ? new Promise<Client[]>((_, no) => {
              fail = no;
            })
          : Promise.resolve(LISTS[account]),
      addClient: () => Promise.reject(new TypeError("network")),
      switchClient: () => new Promise(() => undefined),
    };
    render(
      <ClientPicker
        api={api}
        current={LISTS[account][0]?.id ?? ""}
        onSwitched={() => undefined}
        onUnknown={() => undefined}
        newKey={() => "key-1"}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Clients" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    fireEvent.change(screen.getByLabelText("Name of the client"), { target: { value: "New" } });
    const form = screen.getByLabelText("Name of the client").closest("form");
    if (form === null) throw new Error("no form");
    fireEvent.submit(form);
    await screen.findByText(/Adding it again is safe\./);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" })); // read 2, held

    env.IS_REACT_ACT_ENVIRONMENT = false;
    fail(new TypeError("network"));
    const again = await appears(() =>
      screen.queryByRole("button", { name: "Read the list again" }),
    );
    again.focus();
    again.click(); // read 3, before the effects of the render that showed the button ran
    await new Promise((r) => setTimeout(r, 50));
    env.IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(n).toBe(3);
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Client" }));
  });
});
