// F16-22 and F16-23 (C16, round 2): a connected account's "Live" is neutral, not green, since the
// API cannot tell whether the provider still accepts the access; and where Mailchimp can be
// connected the page no longer says without exception that Levyrail asks for read-only access.
// Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectorAccount } from "../src/connectors.js";
import { Connectors, type ConnectorsApi } from "../src/Connectors.js";

afterEach(cleanup);

const account = (id: string, label: string): ConnectorAccount => ({
  id,
  provider: "notion",
  label,
  host: null,
  created_at: "2026-12-01T10:00:00Z",
  revoked_at: null,
});
const ORGS = [
  ["a", account("00000000-0000-4000-8000-0000000000a1", "Notion A")],
  ["b", account("00000000-0000-4000-8000-0000000000b1", "Notion B")],
] as const;
const api = (row: ConnectorAccount, mailchimp: boolean): ConnectorsApi => ({
  listConnectorAccounts: () => Promise.resolve({ data: [row], more: false }),
  revokeConnectorAccount: () => Promise.reject(new Error("not used")),
  startNotionConnect: () => Promise.reject(new Error("not used")),
  startWooCommerceConnect: () => Promise.reject(new Error("not used")),
  ...(mailchimp ? { connectMailchimp: () => Promise.reject(new Error("not used")) } : {}),
});
const lede = () => document.querySelector(".connectors-lede")?.textContent ?? "";

describe.each(ORGS)("Connections (org %s)", (_org, row) => {
  it("shows Live in a neutral tone", async () => {
    render(<Connectors api={api(row, false)} owner={{}} open={() => undefined} />);
    const live = within(
      (await screen.findByText(row.label)).closest("tr") as HTMLElement,
    ).getByText("Live");
    expect(live.closest(".lr-badge")?.className).toContain("lr-badge--neutral");
  });

  it("with Mailchimp, says read-only only where the service offers it", async () => {
    render(<Connectors api={api(row, true)} owner={{}} open={() => undefined} />);
    await screen.findByText(row.label);
    expect(lede()).toContain("read-only access where the service offers it.");
    expect(lede()).toContain("Mailchimp does not: its card says what its key can do.");
  });

  it("without Mailchimp, keeps the plain sentence", async () => {
    render(<Connectors api={api(row, false)} owner={{}} open={() => undefined} />);
    await screen.findByText(row.label);
    expect(lede()).toContain("Levyrail asks for read-only access.");
    expect(lede()).not.toContain("Mailchimp");
  });
});
