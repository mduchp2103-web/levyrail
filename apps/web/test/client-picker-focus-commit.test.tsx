import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { ClientPicker } from "../src/ClientPicker.js";
import type { Client, ClientsApi } from "../src/clients.js";

/**
 * #1351: the focus must be where it belongs in the same commit that shows the message, not in a
 * later passive effect. A MutationObserver callback runs right after that commit and before any
 * passive effect, so it sees the page as a fast screen reader or a quick key press would. Before
 * the fix the focus was still on <body> there, and a test that read it a little later passed or
 * failed with the timing of the run. Two accounts, each with its own clients.
 */
afterEach(cleanup);

const A1 = "00000000-0000-4000-8000-0000000000a1";
const A2 = "00000000-0000-4000-8000-0000000000a2";
const B1 = "00000000-0000-4000-8000-0000000000b1";
const B3 = "00000000-0000-4000-8000-0000000000b3";
const ACCOUNTS: Record<"a" | "b", Client[]> = {
  a: [
    { id: A1, name: "Client A1", current: true },
    { id: A2, name: "Client A2", current: false },
  ],
  b: [{ id: B1, name: "Client B1", current: true }],
};
const rateLimited = () => Promise.reject(new ApiProblem({ status: 429, code: "rate_limited" }));

function setup(account: "a" | "b") {
  const switches: string[] = [];
  const api: ClientsApi = {
    listClients: () => Promise.resolve(ACCOUNTS[account]),
    addClient: (name) => Promise.resolve({ id: B3, name }),
    switchClient: (id) => {
      switches.push(id);
      return rateLimited();
    },
  };
  render(
    <ClientPicker
      api={api}
      current={ACCOUNTS[account].find((c) => c.current)?.id ?? ""}
      onSwitched={() => {
        throw new Error("no switch happens in these cases");
      }}
      onUnknown={() => {
        throw new Error("every answer here is a definite refusal");
      }}
      newKey={() => "key-1"}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Clients" }));
  return { switches };
}

/** The element that had the focus in the commit that first showed `text`. */
function focusWhenShown(text: RegExp): () => Element | null | undefined {
  let seen: Element | null | undefined;
  const observer = new MutationObserver(() => {
    if (seen === undefined && text.test(document.body.textContent)) {
      seen = document.activeElement;
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return () => seen;
}

describe("the focus is set in the commit that shows the message (#1351)", () => {
  it("account b, added but not switched: Add a client has it", async () => {
    const { switches } = setup("b");
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    fireEvent.change(screen.getByLabelText("Name of the client"), {
      target: { value: "Client B3" },
    });
    const focused = focusWhenShown(/The client was added, but too many changes/);
    const send = screen.getByRole("button", { name: "Add and switch to it" });
    send.focus();
    fireEvent.click(send);
    await waitFor(() => {
      expect(focused()).not.toBeUndefined();
    });
    expect(focused()).toBe(screen.getByRole("button", { name: "Add a client" }));
    expect(switches).toEqual([B3]);
  });

  it("account a, a refused switch: the list has it", async () => {
    const { switches } = setup("a");
    const list = await screen.findByRole("combobox", { name: "Client" });
    const focused = focusWhenShown(/Too many changes for now\. Try again later\./);
    list.focus();
    fireEvent.change(list, { target: { value: A2 } });
    await waitFor(() => {
      expect(focused()).not.toBeUndefined();
    });
    expect(focused()).toBe(screen.getByRole("combobox", { name: "Client" }));
    expect(switches).toEqual([A2]);
  });
});
