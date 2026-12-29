// Connections, second pass (web-v3, coordinator 8113982825 item 4): WooCommerce, Notion and
// Mailchimp in one grid, in that order for the eye and the keyboard; each card's heading keeps the
// service's name with a decorative mark beside it (Notion's held logo, a letter otherwise); every
// card acts with a primary button; the Mailchimp form opens on "Connect Mailchimp" and keeps its
// fields in the page. Two tenants (rule 16).
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectorAccount } from "../src/connectors.js";
import { Connectors, type ConnectorsApi } from "../src/Connectors.js";

afterEach(cleanup);

const account = (id: string, provider: string): ConnectorAccount => ({
  id,
  provider,
  label: `${provider} ${id.slice(-2)}`,
  host: null,
  created_at: "2026-12-01T10:00:00Z",
  revoked_at: null,
});
const ORGS: [string, ConnectorAccount[]][] = [
  ["a", [account("00000000-0000-4000-8000-0000000000a1", "notion")]],
  ["b", [account("00000000-0000-4000-8000-0000000000b1", "woocommerce")]],
];
const api = (rows: ConnectorAccount[]): ConnectorsApi => ({
  listConnectorAccounts: () => Promise.resolve({ data: rows, more: false }),
  revokeConnectorAccount: () => Promise.reject(new Error("not used")),
  startNotionConnect: () => Promise.reject(new Error("not used")),
  startWooCommerceConnect: () => Promise.reject(new Error("not used")),
  ...{ connectMailchimp: () => Promise.reject(new Error("not used")) },
});

describe.each(ORGS)("the connect cards (org %s)", (_org, rows) => {
  it("are WooCommerce, Notion, Mailchimp, each named by its heading with a mark beside it", async () => {
    render(<Connectors api={api(rows)} owner={{}} open={() => undefined} />);
    await screen.findByRole("heading", { name: "Connect Mailchimp" });
    const grid = document.querySelector(".connectors-connect") as HTMLElement;
    const names = within(grid)
      .getAllByRole("heading")
      .map((h) => h.textContent);
    expect(names).toEqual(["Connect a WooCommerce store", "Connect Notion", "Connect Mailchimp"]);
    const marks = [...grid.querySelectorAll(".service-mark")];
    expect(marks.map((m) => m.getAttribute("aria-hidden"))).toEqual(["true", "true", "true"]);
    expect(grid.querySelector(".service-mark--notion img")?.getAttribute("alt")).toBe("");
  });

  it("act with primary buttons; Mailchimp's form opens on Connect, its fields kept in the page", async () => {
    render(<Connectors api={api(rows)} owner={{}} open={() => undefined} />);
    await screen.findByRole("heading", { name: "Connect Mailchimp" });
    for (const name of ["Connect store", "Connect Notion", "Connect Mailchimp"])
      expect(screen.getByRole("button", { name }).className).toContain("lr-btn--primary");
    const open = document.querySelector("details.mailchimp-open") as HTMLDetailsElement;
    expect(open.open).toBe(false);
    expect(open.querySelector("summary")?.textContent).toBe("Connect Mailchimp");
    expect(open.querySelector("summary")?.className).toContain("lr-btn--primary");
    expect(within(open).getByLabelText("API key")).toBeTruthy();
  });
});
