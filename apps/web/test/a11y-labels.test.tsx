import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { CostTable } from "../src/CostTable.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_B } from "./fixtures.js";

afterEach(cleanup);

const COST = {
  currency: "USD",
  lines: [],
  total: { state: "pending", known_micros: "0" },
} as unknown as ActionReceipt["cost"];

/** The element that names `el` through aria-labelledby, which must exist. */
function namer(el: HTMLElement): HTMLElement {
  const id = el.getAttribute("aria-labelledby");
  expect(id).not.toBeNull();
  const found = document.getElementById(id ?? "");
  expect(found).not.toBeNull();
  return found as HTMLElement;
}

// A table takes its name from the visible heading above it (review of #997, nits 2–4): one
// source of truth, so a renamed heading renames the table too.
describe("tables are named by their visible heading", () => {
  it("each cost table by its own Cost heading, even with two on one page", () => {
    render(
      <>
        <CostTable cost={COST} />
        <CostTable cost={COST} />
      </>,
    );
    const tables = screen.getAllByRole("table", { name: "Cost" });
    const headings = screen.getAllByRole("heading", { name: "Cost" });
    expect(tables.map(namer)).toEqual(headings);
  });

  it("the API keys table by the page's h1", async () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(ORG_B);
    render(<ApiKeys api={fake} />);
    await screen.findByText("lr_test_bbbbbbbb…");
    expect(namer(screen.getByRole("table", { name: "API keys" }))).toBe(
      screen.getByRole("heading", { level: 1, name: "API keys" }),
    );
  });
});
