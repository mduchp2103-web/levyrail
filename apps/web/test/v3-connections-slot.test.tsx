// Connections keeps the Mailchimp card's place while the list loads, so nothing below it moves
// when the list comes (C12's end look of web-v3: CLS 0.06–0.10). Two tenants (rule 16).
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectorAccount } from "../src/connectors.js";
import { Connectors, type ConnectorsApi } from "../src/Connectors.js";

afterEach(cleanup);

const account = (id: string, provider: string, revoked: boolean): ConnectorAccount => ({
  id,
  provider,
  label: `${provider} ${id.slice(-2)}`,
  host: null,
  created_at: "2026-12-01T10:00:00Z",
  revoked_at: revoked ? "2026-12-02T10:00:00Z" : null,
});
const ORGS: [string, ConnectorAccount[]][] = [
  ["a", [account("00000000-0000-4000-8000-0000000000a1", "notion", false)]],
  ["b", [account("00000000-0000-4000-8000-0000000000b1", "mailchimp", true)]],
];

function api(
  withMailchimp: boolean,
): ConnectorsApi & { answer: (rows: ConnectorAccount[]) => void } {
  let answer: (rows: ConnectorAccount[]) => void = () => undefined;
  const list = new Promise<{ data: ConnectorAccount[]; more: boolean }>((resolve) => {
    answer = (rows) => {
      resolve({ data: rows, more: false });
    };
  });
  return {
    answer: (rows) => {
      answer(rows);
    },
    listConnectorAccounts: () => list,
    revokeConnectorAccount: () => Promise.reject(new Error("not used")),
    startNotionConnect: () => Promise.reject(new Error("not used")),
    startWooCommerceConnect: () => Promise.reject(new Error("not used")),
    ...(withMailchimp ? { connectMailchimp: () => Promise.reject(new Error("not used")) } : {}),
  };
}
const slot = () => document.querySelector(".mailchimp-slot--pending");

describe.each(ORGS)("the Mailchimp card's place (org %s)", (_org, rows) => {
  it("is kept, hidden from assistive tech, while the list loads, then the card takes it", async () => {
    const a = api(true);
    render(<Connectors api={a} owner={{}} open={() => undefined} />);
    await screen.findByRole("heading", { level: 1, name: "Connections" });
    expect(slot()).not.toBeNull();
    expect(slot()?.getAttribute("aria-hidden")).toBe("true");
    expect(slot()?.textContent).toBe("");

    await act(async () => {
      a.answer(rows);
      await Promise.resolve();
    });
    expect(await screen.findByRole("heading", { name: "Connect Mailchimp" })).toBeTruthy();
    expect(slot()).toBeNull();
  });

  it("is not kept where the card cannot be shown at all", async () => {
    render(<Connectors api={api(false)} owner={{}} open={() => undefined} />);
    await screen.findByRole("heading", { level: 1, name: "Connections" });
    expect(slot()).toBeNull();
  });
});
