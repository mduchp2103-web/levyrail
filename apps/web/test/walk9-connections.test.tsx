// Walk 9, W9-2 (words by C9, levyrail-ops #4): a newcomer who wants a WordPress site finds only
// Notion, WooCommerce and Mailchimp. The page says, once, that no connection is needed for it.
// The line is the same for every organization (rule 16: org A and org B, each with its own list).
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Connectors, type ConnectorsApi } from "../src/Connectors.js";

afterEach(cleanup);

const LINE =
  "WordPress needs no connection here: Levyrail checks the public page your agent names, such as the published post.";
const apiOf = (label: string): ConnectorsApi => ({
  listConnectorAccounts: () =>
    Promise.resolve({
      data: [
        {
          id: "00000000-0000-4000-8000-0000000000a1",
          provider: "notion",
          label,
          host: null,
          created_at: "2026-12-01T10:00:00Z",
          revoked_at: null,
        },
      ],
      more: false,
    }),
  revokeConnectorAccount: () => Promise.reject(new Error("not used")),
  startNotionConnect: () => Promise.reject(new Error("not used")),
  startWooCommerceConnect: () => Promise.reject(new Error("not used")),
});

describe("Connections: WordPress", () => {
  it.each(["Notion of org A", "Notion of org B"])(
    "says once that WordPress needs no connection, for %s",
    async (label) => {
      render(<Connectors api={apiOf(label)} owner={{}} open={() => undefined} />);
      await screen.findByText(label);
      expect(screen.getAllByText(LINE)).toHaveLength(1);
    },
  );
  it("promises no way to add a site: there is no WordPress connect button", async () => {
    render(<Connectors api={apiOf("Notion A")} owner={{}} open={() => undefined} />);
    await screen.findByText("Notion A");
    expect(screen.queryByRole("button", { name: /wordpress/i })).toBeNull();
  });
});
