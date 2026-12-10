// The agency client picker in the header (ADR-005 §12, api-spec §6.3a, #278 7596319712).
// Two accounts: A with clients A1 (current) and A2, B with client B1. A switch hands the new
// session to the app; an unknown outcome is never resent and asks the app to check the session;
// an add keeps one Idempotency-Key for every retry of the same client, and gets a new one after a
// definite refusal.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import type { SignedIn } from "../src/Callback.js";
import { ClientPicker } from "../src/ClientPicker.js";
import type { Client, ClientsApi } from "../src/clients.js";

afterEach(cleanup);

const A1 = "00000000-0000-4000-8000-0000000000a1";
const A2 = "00000000-0000-4000-8000-0000000000a2";
const A3 = "00000000-0000-4000-8000-0000000000a3";
const B1 = "00000000-0000-4000-8000-0000000000b1";
const ACCOUNTS: Record<"a" | "b", Client[]> = {
  a: [
    { id: A1, name: "Client A1", current: true },
    { id: A2, name: "Client A2", current: false },
  ],
  b: [{ id: B1, name: "Client B1", current: true }],
};
const sessionOf = (id: string): SignedIn => ({
  user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: null, email: "a@example.com" },
  org: { id, name: `Client ${id.slice(-2).toUpperCase()}` },
  expires_at: "2026-12-10T20:00:00Z",
});
const refusal = (status: number, code: string) => new ApiProblem({ status, code });

function setup(account: "a" | "b", over: Partial<ClientsApi> = {}) {
  const calls: string[] = [];
  const switched: SignedIn[] = [];
  let unknown = 0;
  let keys = 0;
  const api: ClientsApi = {
    listClients: () => {
      calls.push("list");
      return Promise.resolve(ACCOUNTS[account]);
    },
    addClient: (name, key) => {
      calls.push(`add ${name} ${key}`);
      return Promise.resolve({ id: A3, name });
    },
    switchClient: (id) => {
      calls.push(`switch ${id}`);
      return Promise.resolve(sessionOf(id));
    },
    ...over,
  };
  const wrapped: ClientsApi = {
    listClients: () =>
      over.listClients ? (calls.push("list"), over.listClients()) : api.listClients(),
    addClient: (n, k) =>
      over.addClient ? (calls.push(`add ${n} ${k}`), over.addClient(n, k)) : api.addClient(n, k),
    switchClient: (id) =>
      over.switchClient
        ? (calls.push(`switch ${id}`), over.switchClient(id))
        : api.switchClient(id),
  };
  render(
    <ClientPicker
      api={wrapped}
      current={ACCOUNTS[account].find((c) => c.current)?.id ?? ""}
      onSwitched={(s) => switched.push(s)}
      onUnknown={() => {
        unknown += 1;
      }}
      newKey={() => `key-${++keys}`}
    />,
  );
  return { calls, switched, unknown: () => unknown };
}
const open = () => {
  fireEvent.click(screen.getByRole("button", { name: "Clients" }));
};
const picker = () => screen.findByRole("combobox", { name: "Client" });
const typeName = (name: string) => {
  fireEvent.change(screen.getByLabelText("Name of the client"), { target: { value: name } });
};
const submit = () => {
  fireEvent.click(screen.getByRole("button", { name: "Add and switch to it" }));
};

describe("opening the picker", () => {
  it("asks nothing until it is opened, then lists the account's own clients", async () => {
    const { calls } = setup("a");
    expect(calls).toEqual([]);
    open();
    const select = await picker();
    expect([...(select as HTMLSelectElement).options].map((o) => o.textContent)).toEqual([
      "Client A1",
      "Client A2",
    ]);
    expect((select as HTMLSelectElement).value).toBe(A1);
    expect(document.body.textContent).not.toContain("Client B1");
    expect(calls).toEqual(["list"]);
  });

  it("with one client there is nothing to switch to, only the way to add one", async () => {
    setup("b");
    open();
    await screen.findByRole("button", { name: "Add a client" });
    expect(screen.queryByRole("combobox", { name: "Client" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/Client A/);
  });

  it("a list that cannot be read offers a retry", async () => {
    let n = 0;
    setup("a", {
      listClients: () =>
        ++n === 1 ? Promise.reject(new TypeError("x")) : Promise.resolve(ACCOUNTS.a),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await picker();
  });
});

describe("a switch", () => {
  it("hands the new session to the app, once", async () => {
    const { calls, switched } = setup("a");
    open();
    fireEvent.change(await picker(), { target: { value: A2 } });
    await screen.findByRole("combobox", { name: "Client" });
    await new Promise((r) => setTimeout(r, 0));
    expect(switched.map((s) => s.org.id)).toEqual([A2]);
    expect(calls).toEqual(["list", `switch ${A2}`]);
  });

  it("with no usable answer is not resent: the app checks which client the session is in", async () => {
    const { calls, switched, unknown } = setup("a", {
      switchClient: () => Promise.reject(new TypeError("network")),
    });
    open();
    fireEvent.change(await picker(), { target: { value: A2 } });
    await screen.findByText(/it is not known whether the client changed/);
    expect(unknown()).toBe(1);
    expect(switched).toEqual([]);
    expect(calls.filter((c) => c.startsWith("switch"))).toEqual([`switch ${A2}`]);
  });

  it("to a client that is no longer visible says so and reads the list again", async () => {
    const { calls } = setup("a", { switchClient: () => Promise.reject(refusal(404, "not_found")) });
    open();
    fireEvent.change(await picker(), { target: { value: A2 } });
    await screen.findByText("That client is no longer available.");
    expect(calls).toEqual(["list", `switch ${A2}`, "list"]);
  });

  it("over the rate limit says to try later and changes nothing", async () => {
    const { switched, unknown } = setup("a", {
      switchClient: () => Promise.reject(refusal(429, "rate_limited")),
    });
    open();
    fireEvent.change(await picker(), { target: { value: A2 } });
    await screen.findByText("Too many changes for now. Try again later.");
    expect(switched).toEqual([]);
    expect(unknown()).toBe(0);
  });
});

describe("adding a client", () => {
  it("adds, then switches to the new client", async () => {
    const { calls, switched } = setup("a");
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByRole("button", { name: "Add a client" });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual(["list", "add Client A3 key-1", `switch ${A3}`]);
    expect(switched.map((s) => s.org.id)).toEqual([A3]);
  });

  it("a retry after no usable answer sends the same key, so no second client is added", async () => {
    let n = 0;
    const { calls } = setup("a", {
      addClient: (name) =>
        ++n === 1 ? Promise.reject(new TypeError("network")) : Promise.resolve({ id: A3, name }),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(
      /it is not known whether the client was added\. Adding it again is safe\./,
    );
    submit();
    await screen.findByRole("button", { name: "Add a client" });
    expect(calls.filter((c) => c.startsWith("add"))).toEqual([
      "add Client A3 key-1",
      "add Client A3 key-1",
    ]);
  });

  it("after a definite refusal the next try uses a new key", async () => {
    let n = 0;
    const { calls } = setup("a", {
      addClient: (name) =>
        ++n === 1
          ? Promise.reject(refusal(400, "validation_failed"))
          : Promise.resolve({ id: A3, name }),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText("The name must be 1 to 80 characters, on one line.");
    submit();
    await screen.findByRole("button", { name: "Add a client" });
    expect(calls.filter((c) => c.startsWith("add"))).toEqual([
      "add Client A3 key-1",
      "add Client A3 key-2",
    ]);
  });

  it("at the free limit says so and switches nowhere", async () => {
    const { switched } = setup("a", {
      addClient: () => Promise.reject(refusal(409, "client_limit_reached")),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText("You have reached the free plan's limit of clients.");
    expect(switched).toEqual([]);
  });

  it("added but not switched (rate limit) says the client exists and reads the list again", async () => {
    const { calls, switched } = setup("a", {
      switchClient: () => Promise.reject(refusal(429, "rate_limited")),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(
      "The client was added, but too many changes were made. Choose it from the list later.",
    );
    expect(calls).toEqual(["list", "add Client A3 key-1", `switch ${A3}`, "list"]);
    expect(switched).toEqual([]);
  });

  it("after no usable answer, a refusal of the retry keeps the key: the first may have added it", async () => {
    let n = 0;
    const { calls } = setup("a", {
      addClient: (name) =>
        ++n === 1
          ? Promise.reject(new TypeError("network"))
          : n === 2
            ? Promise.reject(refusal(429, "rate_limited"))
            : Promise.resolve({ id: A3, name }),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(/Adding it again is safe\./);
    submit();
    await screen.findByText("Too many changes for now. Try again later.");
    expect(calls).toEqual(["list", "add Client A3 key-1", "add Client A3 key-1"]); // no re-read
    submit();
    await screen.findByRole("button", { name: "Add a client" });
    expect(calls.filter((c) => c.startsWith("add"))).toEqual([
      "add Client A3 key-1",
      "add Client A3 key-1",
      "add Client A3 key-1",
    ]);
  });

  it("Cancel after no usable answer keeps the name and the key, and reads the list again", async () => {
    const { calls } = setup("a", { addClient: () => Promise.reject(new TypeError("network")) });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(/Adding it again is safe\./);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    expect(screen.getByLabelText<HTMLInputElement>("Name of the client").value).toBe("Client A3");
    submit();
    await screen.findByText(/Adding it again is safe\./);
    expect(calls).toEqual(["list", "add Client A3 key-1", "list", "add Client A3 key-1"]);
  });

  it("added, then no usable answer to the switch: says it was added, asks the app, reads the list", async () => {
    const { calls, unknown } = setup("a", {
      switchClient: () => Promise.reject(new TypeError("network")),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(/^The client was added\. No usable answer arrived/);
    expect(unknown()).toBe(1);
    expect(calls).toEqual(["list", "add Client A3 key-1", `switch ${A3}`, "list"]);
  });

  it("moves the focus into the form, and back to its button on Cancel", async () => {
    setup("a");
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    expect(document.activeElement).toBe(screen.getByLabelText("Name of the client"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add a client" }));
  });
});

describe("while a switch is on its way, and on a lock", () => {
  it("nothing can be sent twice: the list, the add button and the toggle are disabled", async () => {
    setup("a", { switchClient: () => new Promise(() => undefined) });
    open();
    fireEvent.change(await picker(), { target: { value: A2 } });
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Client" }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add a client" }).disabled).toBe(
      true,
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Clients" }).disabled).toBe(true);
  });

  it("a locked account adds no sentence of its own: the app shows the lock", async () => {
    const { switched, unknown } = setup("a", {
      switchClient: () => Promise.reject(refusal(403, "account_locked")),
    });
    open();
    fireEvent.change(await picker(), { target: { value: A2 } });
    await screen.findByRole("combobox", { name: "Client" });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(switched).toEqual([]);
    expect(unknown()).toBe(0);
  });

  it("on the add side too, a locked account adds no sentence of its own", async () => {
    setup("a", { addClient: () => Promise.reject(refusal(403, "account_locked")) });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByRole("button", { name: "Add and switch to it" });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("after no usable answer to an add (review of #1249 at 327a2294)", () => {
  const unknownThen = (then: () => Promise<Client>) => {
    let n = 0;
    return (): Promise<Client> => (++n === 1 ? Promise.reject(new TypeError("network")) : then());
  };

  it("a refusal of the retry does not say the client was not added, and reads the list", async () => {
    const { calls } = setup("a", {
      addClient: unknownThen(() => Promise.reject(refusal(403, "csrf_failed"))),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(/Adding it again is safe\./);
    submit();
    await screen.findByText(
      "It is still not known whether the client was added (csrf_failed). The list is read again.",
    );
    expect(document.body.textContent).not.toContain("was not added");
    expect(calls).toEqual(["list", "add Client A3 key-1", "add Client A3 key-1", "list"]);
  });

  it("a key mismatch drops the key and reads the list; the next add has a new key", async () => {
    let m = 0;
    const { calls } = setup("a", {
      addClient: unknownThen(() =>
        Promise.reject(
          ++m === 1 ? refusal(409, "idempotency_key_mismatch") : refusal(422, "validation_failed"),
        ),
      ),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(/Adding it again is safe\./);
    typeName("Client A4");
    submit();
    await screen.findByText(/check the list before adding another/);
    submit();
    await screen.findByText("The name must be 1 to 80 characters, on one line.");
    submit(); // the mismatch ended the doubt: a definite refusal now drops key-2
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([
      "list",
      "add Client A3 key-1",
      "add Client A4 key-1",
      "list",
      "add Client A4 key-2",
      "add Client A4 key-3",
    ]);
  });

  it("a list that cannot be read again says so and offers a retry", async () => {
    let n = 0;
    setup("a", {
      listClients: () =>
        ++n === 1 ? Promise.resolve(ACCOUNTS.a) : Promise.reject(new TypeError("network")),
      addClient: () => Promise.reject(new TypeError("network")),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(/Adding it again is safe\./);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText("Could not read the list of clients again.");
    expect(screen.getByRole("combobox", { name: "Client" })).toBeTruthy();
  });

  it("reading the list again keeps the focus in the picker, not on the page's heading", async () => {
    let n = 0;
    render(<h1 tabIndex={-1}>Approvals</h1>);
    setup("a", {
      listClients: () =>
        ++n === 2 ? Promise.reject(new TypeError("network")) : Promise.resolve(ACCOUNTS.a),
      addClient: () => Promise.reject(new TypeError("network")),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(/Adding it again is safe\./);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const again = await screen.findByRole("button", { name: "Read the list again" });
    again.focus();
    fireEvent.click(again);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText("Could not read the list of clients again.")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Client" }));
    expect(n).toBe(3);
  });

  it("a second submit while the first is on its way sends nothing", async () => {
    const { calls } = setup("a", { addClient: () => new Promise(() => undefined) });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    const form = screen.getByLabelText("Name of the client").closest("form");
    if (form === null) throw new Error("no form");
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(calls.filter((c) => c.startsWith("add"))).toHaveLength(1);
  });
});

describe("the focus when a switch does not happen", () => {
  it("added but not switched: the focus goes to Add a client", async () => {
    setup("a", { switchClient: () => Promise.reject(refusal(429, "rate_limited")) });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(/^The client was added, but too many changes/);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add a client" }));
  });

  it("a refused switch: the focus goes back to the list", async () => {
    setup("a", { switchClient: () => Promise.reject(refusal(429, "rate_limited")) });
    open();
    fireEvent.change(await picker(), { target: { value: A2 } });
    await screen.findByText("Too many changes for now. Try again later.");
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Client" }));
  });
});

describe("the focus is moved only if it was lost", () => {
  it("a person who moved on while a switch was refused keeps their place", async () => {
    let refuse: (why: unknown) => void = () => undefined;
    render(<input aria-label="Elsewhere" />);
    setup("a", {
      switchClient: () =>
        new Promise((_, no) => {
          refuse = no;
        }),
    });
    open();
    fireEvent.change(await picker(), { target: { value: A2 } });
    const elsewhere = screen.getByLabelText("Elsewhere");
    elsewhere.focus();
    refuse(refusal(429, "rate_limited"));
    await screen.findByText("Too many changes for now. Try again later.");
    expect(document.activeElement).toBe(elsewhere);
  });

  it("with one client and the form open, reading the list again focuses the name field", async () => {
    let n = 0;
    setup("b", {
      listClients: () =>
        ++n === 2 ? Promise.reject(new TypeError("network")) : Promise.resolve(ACCOUNTS.b),
      addClient: (() => {
        let k = 0;
        return () =>
          Promise.reject(++k === 1 ? new TypeError("network") : refusal(403, "csrf_failed"));
      })(),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client B2");
    submit();
    await screen.findByText(/Adding it again is safe\./);
    submit();
    const again = await screen.findByRole("button", { name: "Read the list again" });
    again.focus();
    fireEvent.click(again);
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(screen.getByLabelText("Name of the client"));
  });

  it("reading the list again cannot be pressed while a switch is on its way", async () => {
    let n = 0;
    setup("a", {
      listClients: () =>
        ++n === 2 ? Promise.reject(new TypeError("network")) : Promise.resolve(ACCOUNTS.a),
      addClient: () => Promise.reject(new TypeError("network")),
      switchClient: () => new Promise(() => undefined),
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add a client" }));
    typeName("Client A3");
    submit();
    await screen.findByText(/Adding it again is safe\./);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByRole("button", { name: "Read the list again" });
    fireEvent.change(await picker(), { target: { value: A2 } });
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Read the list again" }).disabled,
    ).toBe(true);
  });
});
