// The private receipt's layout (redesign spec v1, Receipt): the record beside a side panel with the
// public link; cost and events run the full width under both, as the four cost values stay one
// table (hard rule 7), each part a C12 card surface. Two tenants.
import { cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe("receipt page: record and side panel", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])(
    "org %s: the record is beside the side panel; cost and events run the full width under it",
    async (org, id) => {
      const fake = createFakeApi(twoOrgs());
      fake.signInAs(org);
      const setPublication = () => Promise.reject(new Error("not asked in this test"));
      render(<ReceiptPage api={{ ...fake, setPublication }} id={id} />);
      await screen.findByRole("region", { name: "Execution" });
      const side = screen.getByRole("complementary", { name: "Public link" });
      expect(side.textContent).toMatch(/Public link/);
      for (const name of ["Authorization", "Execution", "Verification", "Cost", "Events"]) {
        const section = screen.getByRole("region", { name });
        expect(side.contains(section)).toBe(false);
        expect(section.closest(".lr-card")).not.toBeNull();
      }
      for (const name of ["Cost", "Events"]) {
        expect(screen.getByRole("region", { name }).closest(".receipt-full")).not.toBeNull();
      }
      expect(document.body.textContent).toContain(id);
    },
  );
});

it("without a public link to offer, there is no empty side panel", async () => {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(ORG_A);
  render(<ReceiptPage api={fake} id={ACTION_A1} />);
  await screen.findByRole("region", { name: "Execution" });
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(document.querySelector(".receipt-layout--side")).toBeNull();
});

describe("receipt page: C12's part B notes on #1666", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("org %s: each cost status is a pill with the API's word (B1)", async (org, id) => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ReceiptPage api={fake} id={id} />);
    const cost = await screen.findByRole("region", { name: "Cost" });
    const statuses = [...cost.querySelectorAll('td[data-label="Status"]')];
    expect(statuses.length).toBeGreaterThan(0);
    for (const cell of statuses) {
      const pill = cell.querySelector(".lr-badge");
      expect(pill?.textContent).toBe(cell.textContent);
    }
  });

  it("the ids sit in a muted monospace line that breaks anywhere, not past a phone's edge (B3)", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_A);
    render(<ReceiptPage api={fake} id={ACTION_A1} />);
    const meta = (await screen.findByText(new RegExp(`action ${ACTION_A1}`))).closest("p");
    expect(meta?.className).toBe("receipt-meta");
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\n\.receipt-meta \{[^}]*color: var\(--lr-color-text-muted\);[^}]*font-family: var\(--lr-font-mono\);[^}]*overflow-wrap: anywhere/,
    );
  });
});

describe("receipt page: C12's review of #1690", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("org %s: a receipt with no events says so instead of an empty card (V1)", async (org, id) => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    const api = {
      getActionReceipt: async (x: string) => ({ ...(await fake.getActionReceipt(x)), events: [] }),
    };
    render(<ReceiptPage api={api} id={id} />);
    const events = await screen.findByRole("region", { name: "Events" });
    expect(events.textContent).toContain("No events recorded.");
    expect(events.querySelector("ol")).toBeNull();
  });

  it("evidence wraps whole on a phone, in the mono face (V2)", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\n\.receipt-card pre \{[^}]*font-family: var\(--lr-font-mono\);[^}]*white-space: pre-wrap;[^}]*overflow-wrap: anywhere/,
    );
  });
});
