// R7-12g, C7's nit on #2714: "Next: check a result" names a Notion account only while it is live.
// A revoked account cannot be checked, so with one revoked and none live the general line stays;
// with one revoked and one live, the live one is named. Two workspaces.
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Connectors, type ConnectorsApi } from "../src/Connectors.js";

afterEach(cleanup);

const account = (id: string, label: string, revoked: string | null = null) => ({
  id,
  provider: "notion",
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
const named = (label: string) =>
  `Your agent can now ask Levyrail to check what it wrote in ${label}.`;
const next = () => screen.getByRole("region", { name: "Next: check a result" });
const REVOKED_AT = "2026-12-20T10:00:00Z";

describe.each([
  ["a", "00000000-0000-4000-8000-0000000000a"],
  ["b", "00000000-0000-4000-8000-0000000000b"],
])("Connections (org %s)", (org, idBase) => {
  it("a lone revoked Notion account is not named", async () => {
    const gone = `Revoked Notion of org ${org}`;
    const api = apiOf([account(`${idBase}1`, gone, REVOKED_AT)]);
    render(<Connectors api={api} owner={{}} open={() => undefined} />);
    await waitFor(() => {
      expect(within(next()).getByText(GENERAL)).toBeTruthy();
    });
    expect(next().textContent).not.toContain(gone);
  });

  it("with one revoked and one live, the live one is named", async () => {
    const gone = `Revoked Notion of org ${org}`;
    const live = `Live Notion of org ${org}`;
    const api = apiOf([account(`${idBase}1`, gone, REVOKED_AT), account(`${idBase}2`, live)]);
    render(<Connectors api={api} owner={{}} open={() => undefined} />);
    await waitFor(() => {
      expect(within(next()).getByText(named(live))).toBeTruthy();
    });
    expect(next().textContent).not.toContain(gone);
  });
});
