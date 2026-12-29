// R7-12g (C12, round 7, medium for the 5-minute goal): Connections ended with no next step, and
// did not say where to call verify from. A last card, "Next: check a result", names the four
// places (MCP, the Python or TypeScript SDK, the API, n8n) and links to where the calls are
// written. With one live Notion account it names that account (C9 8137410799: no Shopify until
// this page can connect it);
// otherwise a general line (C9). R7-12h: the WordPress line comes before
// the connect cards, not under them. Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Connectors, type ConnectorsApi } from "../src/Connectors.js";

afterEach(cleanup);

const WP =
  "WordPress needs no connection here: Levyrail checks the public page your agent names, such as the published post.";
const account = (
  id: string,
  label: string,
  revoked: string | null = null,
  provider = "notion",
) => ({
  id,
  provider,
  label,
  host: null,
  created_at: "2026-12-01T10:00:00Z",
  revoked_at: revoked,
});
const apiOf = (data: ReturnType<typeof account>[]): ConnectorsApi => ({
  listConnectorAccounts: () => Promise.resolve({ data, more: false }),
  revokeConnectorAccount: () => Promise.reject(new Error("not used")),
  startNotionConnect: () => Promise.reject(new Error("not used")),
  startWooCommerceConnect: () => Promise.reject(new Error("not used")),
});
const GENERAL =
  "Your agent can ask Levyrail to check what it wrote in a connected Notion workspace.";
const next = () => screen.getByRole("region", { name: "Next: check a result" });

describe.each([
  ["a", "Notion of org A", "00000000-0000-4000-8000-0000000000a1"],
  ["b", "Notion of org B", "00000000-0000-4000-8000-0000000000b1"],
])("Connections (org %s)", (_o, label, id) => {
  it("ends with the next step, naming the one live account", async () => {
    render(<Connectors api={apiOf([account(id, label)])} owner={{}} open={() => undefined} />);
    await screen.findByText(label);
    const card = next();
    expect(
      within(card).getByText(`Your agent can now ask Levyrail to check what it wrote in ${label}.`),
    ).toBeTruthy();
    expect(card.textContent).toContain(
      "It calls verify from where it runs: MCP, the Python or TypeScript SDK, the API, or n8n.",
    );
    const link = within(card).getByRole("link", { name: "How to call verify" });
    expect(link.getAttribute("href")).toBe("https://levyrail.com/#ctabs-h");
    // The last thing on the page.
    const page = card.parentElement?.closest("section");
    expect(page?.lastElementChild?.contains(card)).toBe(true);
  });

  it("with no account, or several, the first line names none", async () => {
    render(<Connectors api={apiOf([])} owner={{}} open={() => undefined} />);
    await screen.findByText("No connectors yet.");
    expect(within(next()).getByText(GENERAL)).toBeTruthy();
    cleanup();
    render(
      <Connectors
        api={apiOf([account(id, label), account(`${id.slice(0, -1)}2`, `${label} 2`)])}
        owner={{}}
        open={() => undefined}
      />,
    );
    await screen.findByText(`${label} 2`);
    expect(within(next()).getByText(GENERAL)).toBeTruthy();
  });

  it("one live account that verify cannot check (Mailchimp) gets the general line (C9)", async () => {
    render(
      <Connectors
        api={apiOf([account(id, label, null, "mailchimp")])}
        owner={{}}
        open={() => undefined}
      />,
    );
    await screen.findByText(label);
    expect(within(next()).getByText(GENERAL)).toBeTruthy();
  });

  it("one live Shopify account, which this page cannot connect, gets the general line", async () => {
    render(
      <Connectors
        api={apiOf([account(id, label, null, "shopify")])}
        owner={{}}
        open={() => undefined}
      />,
    );
    await screen.findByText(label);
    expect(within(next()).getByText(GENERAL)).toBeTruthy();
  });

  it("the WordPress line comes before the connect cards (R7-12h)", async () => {
    render(<Connectors api={apiOf([account(id, label)])} owner={{}} open={() => undefined} />);
    await screen.findByText(label);
    const wp = screen.getByText(WP);
    const firstCard = screen.getByText("Connect a WooCommerce store");
    expect(wp.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
