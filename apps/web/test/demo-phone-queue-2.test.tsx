import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { CostTable } from "../src/CostTable.js";
import { createFakeApi, type FakeOrg } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { HASH_A, HASH_B, ORG_A, ORG_B, SITE_A, SITE_B, action, twoOrgs } from "./fixtures.js";

/**
 * C7's nits on #1328 (the approvals queue as cards on a phone) and on #1329 (the fake receipt's
 * DENY in both workspaces). A new file: the cases of the merged ones stay as they are (rule 9).
 */
afterEach(cleanup);

const id = (org: string, n: number) => `00000000-0000-4000-8000-000000000${org}0${String(n)}`;

function orgs(): FakeOrg[] {
  const [a, b] = twoOrgs() as [FakeOrg, FakeOrg];
  return [
    {
      ...a,
      actions: [
        action(id("a", 1), SITE_A, HASH_A),
        action(id("a", 2), SITE_A, HASH_A, "AUTHORIZED"),
        action(id("a", 3), SITE_A, HASH_A, "DENIED"),
      ],
    },
    {
      ...b,
      actions: [
        action(id("b", 1), SITE_B, HASH_B),
        action(id("b", 2), SITE_B, HASH_B, "AUTHORIZED"),
        action(id("b", 3), SITE_B, HASH_B, "DENIED"),
      ],
    },
  ];
}

describe.each([
  { org: ORG_A, site: SITE_A, other: SITE_B, mine: "a" },
  { org: ORG_B, site: SITE_B, other: SITE_A, mine: "b" },
])("phone queue, workspace $org", ({ org, site, other, mine }) => {
  async function allRows() {
    const api = createFakeApi(orgs());
    api.signInAs(org);
    render(<ActionQueue api={api} />);
    await screen.findAllByText(site, { selector: "td" });
    fireEvent.change(screen.getByLabelText(/^State/), { target: { value: "" } });
    await waitFor(() => {
      expect(screen.getAllByRole("row")).toHaveLength(4); // the header and the three actions
    });
    expect(document.body.innerHTML).not.toContain(other);
    expect(document.body.innerHTML).toContain(id(mine, 3));
    return screen.getByRole("table");
  }

  it("names every cell of every row with its column, not only the first row's", async () => {
    const table = await allRows();
    const heads = within(table)
      .getAllByRole("columnheader")
      .map((th) => th.textContent);
    const body = within(table).getAllByRole("row").slice(1);
    expect(body).toHaveLength(3);
    for (const row of body)
      expect(
        within(row)
          .getAllByRole("cell")
          .map((td) => td.getAttribute("data-label")),
      ).toEqual(heads);
  });

  it("states the table's roles, which a WebKit drops when a phone changes their display", async () => {
    const table = await allRows();
    expect(table.getAttribute("role")).toBe("table");
    for (const tr of table.querySelectorAll("tr")) expect(tr.getAttribute("role")).toBe("row");
    for (const th of table.querySelectorAll("th"))
      expect(th.getAttribute("role")).toBe("columnheader");
    for (const td of table.querySelectorAll("td")) expect(td.getAttribute("role")).toBe("cell");
    for (const group of table.querySelectorAll("thead, tbody"))
      expect(group.getAttribute("role")).toBe("rowgroup");
  });
});

describe("phone queue: the column name before a value is not read twice", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
    "utf8",
  );
  const rule = /table\.cards td::before\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";

  it("gives the generated name an empty alternative text, after a plain fallback", () => {
    const plain = rule.indexOf("content: attr(data-label);");
    const silent = rule.indexOf('content: attr(data-label) / "";');
    expect(plain).toBeGreaterThanOrEqual(0);
    expect(silent).toBeGreaterThan(plain);
  });
});

describe.each([
  { org: ORG_A, denied: id("a", 3) },
  { org: ORG_B, denied: id("b", 3) },
])("fake receipt, workspace $org", ({ org, denied }) => {
  it("a DENIED action without a person's decision was denied by a named rule", async () => {
    const api = createFakeApi(orgs());
    api.signInAs(org);
    const { policy } = await api.getActionReceipt(denied);
    expect(policy.decision).toBe("DENY");
    expect(policy.matched_rules.length).toBeGreaterThan(0);
    expect(policy.document_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

/** The receipt's cost on a phone: the same cards, so the Stripe refund demo shows every column. */
describe.each(["USD", "EUR"])("phone cost table, %s", (currency) => {
  const cost: ActionReceipt["cost"] = {
    currency,
    lines: [
      {
        kind: "generation",
        operation_id: "op-1",
        cost_status: "PENDING",
        amount: { state: "pending", reserved_micros: "250000" },
      },
      {
        kind: "publish",
        operation_id: "op-2",
        cost_status: "NOT_APPLICABLE",
        amount: { state: "known", amount_micros: "0" },
      },
    ] as ActionReceipt["cost"]["lines"],
    total: { state: "pending", known_micros: "0" },
  };

  it("is a table of cards, every cell named by its column, its roles stated", () => {
    render(<CostTable cost={cost} />);
    const table = screen.getByRole("table");
    expect(table.classList.contains("cards")).toBe(true);
    expect(table.getAttribute("role")).toBe("table");
    const heads = within(table)
      .getAllByRole("columnheader")
      .map((th) => th.textContent);
    expect(heads).toEqual([
      "Line",
      "Status",
      "Estimated",
      "Reserved",
      "Metered",
      "Reconciled",
      "Best known",
    ]);
    const body = within(table).getAllByRole("row").slice(1);
    expect(body).toHaveLength(2);
    for (const row of body) {
      expect(row.getAttribute("role")).toBe("row");
      const cells = within(row).getAllByRole("cell");
      for (const td of cells) expect(td.getAttribute("role")).toBe("cell");
      expect(cells.map((td) => td.getAttribute("data-label"))).toEqual(heads);
    }
  });
});
