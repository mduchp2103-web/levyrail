// The Connectors page (spec §6.6a, ADR-011 §2.5, ADR-011c):
// - lists the org's accounts, live and revoked; a live one is revoked after a confirmation, and
//   its row then shows as revoked;
// - "Connect Notion" and the WooCommerce form open the address the API answers, https only, and
//   say in an alert why nothing opened;
// - the page cannot tell a viewer from an owner: the server's 403 is said as the role sentence;
// - the sentence after `?connected=` or `?error=` is shown once and leaves the address bar.
// Two tenants (rule 16): org A and org B, each with its own accounts.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { CONNECT_ERROR_SENTENCES, forgetConnectResult } from "../src/connectors.js";
import type { ConnectorAccount } from "../src/connectors.js";
import { Connectors, type ConnectorsApi } from "../src/Connectors.js";

afterEach(() => {
  cleanup();
  forgetConnectResult();
  window.history.replaceState(null, "", "/");
});

const A1 = "00000000-0000-4000-8000-0000000000a1";
const A2 = "00000000-0000-4000-8000-0000000000a2";
const B1 = "00000000-0000-4000-8000-0000000000b1";

const row = (
  id: string,
  label: string,
  over: Partial<ConnectorAccount> = {},
): ConnectorAccount => ({
  id,
  provider: "notion",
  label,
  host: null,
  created_at: "2026-12-01T10:00:00Z",
  revoked_at: null,
  ...over,
});
const orgA = () => [
  row(A1, "Notion A"),
  row(A2, "Store A", {
    provider: "woocommerce",
    host: "shop.a.example",
    revoked_at: "2026-12-02T10:00:00Z",
  }),
];
const orgB = () => [row(B1, "Store B", { provider: "woocommerce", host: "shop.b.example" })];

const problem = (status: number, code: string) => new ApiProblem({ status, code });

interface Fake extends ConnectorsApi {
  calls: string[];
}
const OWNER = {};
function fake(rows: ConnectorAccount[], over: Partial<ConnectorsApi> = {}): Fake {
  let held = rows.map((r) => ({ ...r }));
  const api: Fake = {
    calls: [],
    listConnectorAccounts: () => {
      api.calls.push("list");
      return Promise.resolve({ data: held.map((r) => ({ ...r })), more: false });
    },
    revokeConnectorAccount: (id) => {
      api.calls.push(`revoke ${id}`);
      held = held.map((r) => (r.id === id ? { ...r, revoked_at: "2026-12-18T09:00:00Z" } : r));
      const found = held.find((r) => r.id === id);
      return found === undefined
        ? Promise.reject(problem(404, "not_found"))
        : Promise.resolve(found);
    },
    startNotionConnect: () => {
      api.calls.push("notion");
      return Promise.resolve("https://api.notion.com/v1/oauth/authorize?state=s");
    },
    startWooCommerceConnect: (store) => {
      api.calls.push(`store ${store}`);
      return Promise.resolve(`https://${new URL(store).host}/wc-auth/v1/authorize`);
    },
  };
  for (const [k, f] of Object.entries(over))
    (api as unknown as Record<string, unknown>)[k] = (...a: unknown[]) => {
      api.calls.push(k);
      return (f as (...x: unknown[]) => unknown)(...a);
    };
  return api;
}

async function show(api: ConnectorsApi, open = vi.fn<(url: string) => void>()) {
  render(<Connectors api={api} owner={OWNER} open={open} />);
  await screen.findByRole("heading", { level: 1, name: "Connections" });
  return open;
}
const table = () => screen.findByRole("table", { name: "Connectors of this organization" });
const rowOf = async (label: string) => {
  const cell = within(await table()).getByText(label);
  const tr = cell.closest("tr");
  if (tr === null) throw new Error(`no row for ${label}`);
  return tr;
};

describe.each([
  ["A", orgA, "Notion A", "Store B"],
  ["B", orgB, "Store B", "Notion A"],
] as const)("the list (org %s)", (_, rows, mine, other) => {
  it("shows the org's accounts only, with their state", async () => {
    await show(fake(rows()));
    const t = await table();
    expect(within(t).getByText(mine)).toBeTruthy();
    expect(within(t).queryByText(other)).toBeNull();
  });
});

describe("the list", () => {
  it("a live row has Revoke, a revoked row says revoked and has none", async () => {
    await show(fake(orgA()));
    const live = await rowOf("Notion A");
    expect(within(live).getByText("Live")).toBeTruthy();
    expect(within(live).getByRole("button", { name: "Revoke Notion A" })).toBeTruthy();
    const gone = await rowOf("Store A");
    expect(within(gone).getByText("Revoked")).toBeTruthy();
    expect(within(gone).getByText("shop.a.example")).toBeTruthy();
    expect(within(gone).getByText("WooCommerce")).toBeTruthy();
    expect(within(gone).queryByRole("button")).toBeNull();
  });

  it("no account: the empty state, no table", async () => {
    await show(fake([]));
    await screen.findByText("No connectors yet.");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("a failed read says so and can be tried again", async () => {
    let fail = true;
    const api = fake(orgB(), {
      listConnectorAccounts: () =>
        fail
          ? Promise.reject(problem(200, "invalid_response"))
          : Promise.resolve({ data: orgB(), more: false }),
    });
    await show(api);
    await screen.findByText("Could not load the connectors.");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await rowOf("Store B");
  });

  it("more rows than shown is said", async () => {
    const api = fake(orgA(), {
      listConnectorAccounts: () => Promise.resolve({ data: orgA(), more: true }),
    });
    await show(api);
    await screen.findByText("Only the 100 newest connectors are shown.");
  });
});

describe("revoke", () => {
  it("asks first; confirmed, the row shows as revoked", async () => {
    const api = fake(orgA());
    await show(api);
    fireEvent.click(
      within(await rowOf("Notion A")).getByRole("button", { name: "Revoke Notion A" }),
    );
    const dialog = screen.getByRole("alertdialog", { name: "Confirm revoke" });
    expect(api.calls).not.toContain(`revoke ${A1}`);
    await waitFor(() => {
      expect(document.activeElement).toBe(dialog);
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm: revoke Notion A" }));
    await waitFor(() => {
      expect(within(screen.getByRole("table")).getAllByText("Revoked")).toHaveLength(2);
    });
    expect(api.calls).toContain(`revoke ${A1}`);
    const r = await rowOf("Notion A");
    expect(within(r).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("Keep it sends nothing", async () => {
    const api = fake(orgA());
    await show(api);
    fireEvent.click(
      within(await rowOf("Notion A")).getByRole("button", { name: "Revoke Notion A" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.calls.filter((c) => c.startsWith("revoke"))).toEqual([]);
    expect(within(await rowOf("Notion A")).getByText("Live")).toBeTruthy();
  });

  it("a viewer's revoke: the server's 403 is the role sentence, the row stays live", async () => {
    const api = fake(orgB(), {
      revokeConnectorAccount: () => Promise.reject(problem(403, "insufficient_role")),
    });
    await show(api);
    fireEvent.click(within(await rowOf("Store B")).getByRole("button", { name: "Revoke Store B" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: revoke Store B" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Only an owner or an admin can revoke a connector.",
    );
    expect(within(await rowOf("Store B")).getByText("Live")).toBeTruthy();
  });

  it("an unclear answer says so and reads the list again", async () => {
    const api = fake(orgB(), {
      revokeConnectorAccount: () => Promise.reject(new Error("network")),
    });
    await show(api);
    fireEvent.click(within(await rowOf("Store B")).getByRole("button", { name: "Revoke Store B" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm: revoke Store B" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/may or may not be revoked/);
    expect(api.calls.filter((c) => c === "list")).toHaveLength(2);
  });
});

describe("Connect Notion", () => {
  it("opens the https address the API answered", async () => {
    const api = fake(orgA());
    const open = await show(api);
    fireEvent.click(screen.getByRole("button", { name: "Connect Notion" }));
    await waitFor(() => {
      expect(open).toHaveBeenCalledWith("https://api.notion.com/v1/oauth/authorize?state=s");
    });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each(["http://api.notion.com/x", "javascript:alert(1)", "//evil.example/x"])(
    "never opens %s",
    async (url) => {
      const api = fake(orgA(), { startNotionConnect: () => Promise.resolve(url) });
      const open = await show(api);
      fireEvent.click(screen.getByRole("button", { name: "Connect Notion" }));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Could not start the connection. Try again.",
      );
      expect(open).not.toHaveBeenCalled();
    },
  );

  it.each([
    [problem(404, "not_found"), "Connecting Notion is not available yet."],
    [problem(503, "service_unavailable"), "Connecting Notion is not available yet."],
    [
      problem(409, "connector_exists"),
      "Notion is already connected. Revoke it first to connect it again.",
    ],
    [problem(403, "insufficient_role"), "Only an owner or an admin can connect an account."],
    [problem(500, "internal"), "Could not start the connection. Try again."],
    [new Error("network"), "Could not start the connection. Try again."],
  ])("%s says: %s", async (err, sentence) => {
    const api = fake(orgA(), { startNotionConnect: () => Promise.reject(err) });
    const open = await show(api);
    fireEvent.click(screen.getByRole("button", { name: "Connect Notion" }));
    expect((await screen.findByRole("alert")).textContent).toBe(sentence);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("Connect a WooCommerce store", () => {
  const submit = (value: string) => {
    fireEvent.change(screen.getByLabelText("Store address"), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Connect store" }));
  };

  it.each([
    ["A", orgA, "https://shop.a.example"],
    ["B", orgB, "https://shop.b.example"],
  ] as const)("org %s: sends the store and opens its authorize page", async (_, rows, store) => {
    const seen: string[] = [];
    const api = fake(rows(), {
      startWooCommerceConnect: (s: string) => {
        seen.push(s);
        return Promise.resolve(`${store}/wc-auth/v1/authorize`);
      },
    });
    const open = await show(api);
    submit(`  ${store}  `);
    await waitFor(() => {
      expect(open).toHaveBeenCalledWith(`${store}/wc-auth/v1/authorize`);
    });
    expect(seen).toEqual([store]);
  });

  it("an empty address sends nothing", async () => {
    const api = fake(orgA());
    await show(api);
    submit("   ");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That does not look like a public https store address.",
    );
    expect(api.calls.filter((c) => c.startsWith("store"))).toEqual([]);
  });

  it("a non-https authorize address is never opened", async () => {
    const api = fake(orgA(), {
      startWooCommerceConnect: () => Promise.resolve("http://shop.a.example/wc-auth/v1/authorize"),
    });
    const open = await show(api);
    submit("https://shop.a.example");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not start the connection. Try again.",
    );
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    [problem(400, "validation_failed"), "That does not look like a public https store address."],
    [
      problem(422, "rest_unavailable"),
      "The store does not answer on the WooCommerce REST API. Turn on pretty permalinks and check that WooCommerce is active.",
    ],
    [
      problem(409, "connector_exists"),
      "This store is already connected. Revoke it first to connect it again.",
    ],
    // A viewer cannot be told apart in the page: the server's refusal says it.
    [problem(403, "insufficient_role"), "Only an owner or an admin can connect a store."],
    [problem(404, "not_found"), "Connecting a store is not available yet."],
    [problem(503, "service_unavailable"), "Connecting a store is not available yet."],
    [problem(403, "csrf_failed"), "Could not start the connection. Try again."],
    [problem(409, "session_changed"), "Could not start the connection. Try again."],
    [problem(429, "rate_limited"), "Could not start the connection. Try again."],
    [problem(500, "internal"), "Could not start the connection. Try again."],
    [problem(200, "invalid_response"), "Could not start the connection. Try again."],
    [new Error("network"), "Could not start the connection. Try again."],
  ])("%s says: %s", async (err, sentence) => {
    const api = fake(orgA(), { startWooCommerceConnect: () => Promise.reject(err) });
    const open = await show(api);
    submit("https://shop.a.example");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(sentence);
    expect(open).not.toHaveBeenCalled();
    // The field and the button are there for another try.
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Connect store" }).disabled).toBe(
      false,
    );
  });
});

describe("after a connect", () => {
  it("?connected=notion is said once and leaves the address bar", async () => {
    window.history.replaceState(null, "", "/connectors?connected=notion");
    await show(fake(orgA()));
    expect(screen.getByText("Connected: Notion.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(window.location.search).toBe("");
    // A reload (a new mount) does not say it again.
    cleanup();
    await show(fake(orgA()));
    expect(screen.queryByText("Connected: Notion.")).toBeNull();
  });

  it("a typed ?connected= link with no live account of that provider does not say Connected", async () => {
    window.history.replaceState(null, "", "/connectors?connected=notion");
    await show(fake(orgB())); // only a store
    await table();
    expect(screen.queryByText("Connected: Notion.")).toBeNull();
    expect(
      screen.getByText("Back from the connection page. The list below shows what is connected."),
    ).toBeTruthy();
    cleanup();
    window.history.replaceState(null, "", "/connectors?connected=notion");
    // A revoked Notion account does not back it either.
    await show(fake([row(A1, "Notion A", { revoked_at: "2026-12-02T10:00:00Z" })]));
    await table();
    expect(screen.queryByText("Connected: Notion.")).toBeNull();
  });

  it("?error=oauth_failed is an alert with the sentence about a key left", async () => {
    window.history.replaceState(null, "", "/connectors?error=oauth_failed");
    await show(fake(orgA()));
    expect(screen.getByRole("alert").textContent).toBe(CONNECT_ERROR_SENTENCES.oauth_failed);
    expect(window.location.pathname).toBe("/connectors");
    expect(window.location.search).toBe("");
  });

  it("an unknown provider says nothing; the address is cleaned", async () => {
    window.history.replaceState(null, "", "/connectors?connected=evil");
    await show(fake(orgA()));
    expect(screen.queryByText(/Connected:/)).toBeNull();
    expect(window.location.search).toBe("");
  });

  it("a new session (org) drops the sentence", async () => {
    window.history.replaceState(null, "", "/connectors?error=oauth_denied");
    const a = fake(orgA());
    const { rerender } = render(<Connectors api={a} owner={OWNER} open={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toBe(CONNECT_ERROR_SENTENCES.oauth_denied);
    const b = fake(orgB());
    await act(async () => {
      rerender(<Connectors api={b} owner={OWNER} open={vi.fn()} />);
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    await rowOf("Store B");
    expect(screen.queryByText("Notion A")).toBeNull();
  });
});
