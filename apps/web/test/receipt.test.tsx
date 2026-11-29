import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { formatMicros } from "../src/money.js";
import type { CostValues, ReceiptAdditions } from "../src/planned.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, HASH_B, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

type Cost = ActionReceipt["cost"];
type Line = Cost["lines"][number] & CostValues;

/** Org A's receipt of ACTION_A1 with the given parts; the API answer is what the page gets. */
function receiptPage(
  parts: { cost?: Cost; results?: ActionReceipt["verification"]["results"] } = {},
  more: ReceiptAdditions = {},
  axes: Partial<ActionReceipt["verification"] & { execution: string }> = {},
) {
  const orgs = twoOrgs();
  Object.assign(orgs[0]?.actions[0] ?? {}, parts);
  const fake = createFakeApi(orgs);
  fake.signInAs(ORG_A);
  const api = {
    getActionReceipt: async (id: string) => {
      const r = await fake.getActionReceipt(id);
      return {
        ...r,
        ...more,
        execution: { ...r.execution, status: axes.execution ?? r.execution.status },
        verification: { ...r.verification, status: axes.status ?? r.verification.status },
      };
    },
  };
  return render(<ReceiptPage api={api} id={ACTION_A1} />);
}
const costOf = (line: Line, total: Cost["total"]): Cost => ({
  currency: "USD",
  lines: [line],
  total,
});
const cells = async () =>
  [...within(await screen.findByRole("region", { name: "Cost" })).getAllByRole("cell")].map(
    (c) => c.textContent,
  );
/** No cell and no total may read as a zero amount. */
const ZERO = /^(Total: )?-?0+([.,]0+)?( [A-Z]{3})?$/;

describe("money on the screen (hard rule 1)", () => {
  it("formats micro-unit strings exactly, without number arithmetic or rounding", () => {
    expect(formatMicros("1500000")).toBe("1.50");
    expect(formatMicros("1")).toBe("0.000001");
    expect(formatMicros("0")).toBe("0.00");
    expect(formatMicros("-2500001")).toBe("-2.500001");
    expect(formatMicros("123456789012345678901234567890")).toBe("123456789012345678901234.56789");
    expect(formatMicros("9007199254740993")).toBe("9007199254.740993"); // above 2^53
    for (const bad of ["", "1.5", "1e3", " 1", "abc", "0x10"]) expect(formatMicros(bad)).toBeNull();
  });
});

describe("private receipt (spec LEV-005 §3.1, §3.4)", () => {
  it("a pending cost is the word pending, in the line and in the total, never 0", async () => {
    const line: Line = {
      kind: "generation",
      operation_id: "op-1",
      cost_status: "PENDING",
      amount: { state: "pending", reserved_micros: "250000" },
      estimated: { state: "known", amount_micros: "250000", basis: "server_cap" },
      reserved: { state: "known", amount_micros: "250000" },
      metered: { state: "pending" },
      reconciled: { state: "pending" },
    };
    receiptPage({ cost: costOf(line, { state: "pending", known_micros: "0" }) });
    expect(await cells()).toEqual([
      "generation",
      "PENDING",
      "0.25 USD (server cap)",
      "0.25 USD",
      "pending",
      "pending",
    ]);
    expect(screen.getByTestId("cost-total").textContent).toBe("Total: pending");
    for (const text of [...(await cells()), screen.getByTestId("cost-total").textContent])
      expect(text).not.toMatch(ZERO);
  });

  it("the four cost values are four separate columns; a customer figure is labelled self-reported", async () => {
    const line: Line = {
      kind: "generation",
      operation_id: "op-2",
      cost_status: "METERED",
      amount: { state: "known", amount_micros: "310000", basis: "provider_usage" },
      estimated: { state: "known", amount_micros: "400000", basis: "customer_estimate" },
      reserved: { state: "not_applicable", note: "released" },
      metered: { state: "known", amount_micros: "310000", basis: "customer_reported" },
      reconciled: { state: "not_applicable", note: "no billing source" },
    };
    receiptPage({ cost: costOf(line, { state: "known", amount_micros: "310000" }) });
    expect((await cells()).slice(2)).toEqual([
      "0.40 USD (customer estimate)",
      "n/a (released)",
      "0.31 USD (self-reported by the customer)",
      "n/a (no billing source)",
    ]);
    expect(screen.getByTestId("cost-total").textContent).toBe("Total: 0.31 USD");
  });

  it("a fractional amount shows the server's rounded-up value, with the exact value on hover", async () => {
    const line: Line = {
      kind: "generation",
      operation_id: "op-3",
      cost_status: "METERED",
      amount: { state: "known", amount_micros: "1234568", basis: "provider_usage" },
      metered: {
        state: "known",
        amount_micros: "1234568",
        basis: "provider_usage",
        exact: { num: "12345671", den: "10" },
      },
    };
    receiptPage({ cost: costOf(line, { state: "known", amount_micros: "1234568" }) });
    await cells();
    const shown = screen.getByText("1.234568 USD", { selector: "span" });
    expect(shown.getAttribute("title")).toBe("exact: 12345671/10 micro-units, rounded up");
  });

  it("a server that does not send the four values shows 'not reported', never 0", async () => {
    receiptPage();
    expect(await cells()).toEqual([
      "publish",
      "NOT_APPLICABLE",
      "not reported",
      "not reported",
      "not reported",
      "not reported",
    ]);
    expect(screen.getByText("Execution mode").nextElementSibling?.textContent).toBe("not reported");
    expect(screen.getByText("Evidence level").nextElementSibling?.textContent).toBe("not reported");
  });

  it("partly known total: pending with what is known so far", async () => {
    const line: Line = {
      kind: "generation",
      operation_id: null,
      cost_status: "PENDING",
      amount: { state: "pending" },
    };
    receiptPage({ cost: costOf(line, { state: "pending", known_micros: "120000" }) });
    await cells();
    expect(screen.getByTestId("cost-total").textContent).toBe(
      "Total: pending (known so far: 0.12 USD)",
    );
  });

  it("execution mode and evidence level: a self-reported success is never shown as verified", async () => {
    receiptPage(
      {},
      { execution_mode: "delegated", evidence_level: "self_reported" },
      { execution: "SUCCEEDED" },
    );
    await cells();
    expect(screen.getByText("Execution mode").nextElementSibling?.textContent).toBe("delegated");
    expect(screen.getByText("Evidence level").nextElementSibling?.textContent).toBe(
      "Self-reported by the customer: not checked by Levyrail",
    );
    expect(
      within(screen.getByRole("region", { name: "Execution" })).getByText("SUCCEEDED"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Verification" })).getByText("NOT_CHECKED"),
    ).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/verified/i);
  });

  it.each([
    [null, "None yet"],
    ["observed", /^Observed: .* no independent check$/],
    ["verified", /^Verified: /],
    ["certified", "certified (not a level this page knows; treat as unverified)"],
  ])("evidence level %j reads %s", async (level, text) => {
    receiptPage({}, { evidence_level: level });
    await cells();
    const shown = screen.getByText("Evidence level").nextElementSibling?.textContent ?? "";
    if (typeof text === "string") expect(shown).toBe(text);
    else expect(shown).toMatch(text);
  });

  it("VERIFIED without passing evidence in the receipt is shown as UNKNOWN (hard rule 6)", async () => {
    receiptPage({}, {}, { status: "VERIFIED" });
    await cells();
    const section = screen.getByRole("region", { name: "Verification" });
    expect(section.querySelector("p")?.textContent).toMatch(/^UNKNOWN \(/);
    cleanup();
    const evidence = {
      fetched_at: "2026-12-01T00:00:00Z",
      post_id: "42",
      status: "publish",
      modified_gmt: null,
      content_hash: null,
      expected_content_hash: null,
      checks: null,
      link: null,
      error: null,
    };
    const result = {
      result_id: "00000000-0000-4000-8000-0000000000e1",
      check: "rest_readback" as const,
      result: "pass" as const,
      checked_at: "2026-12-01T00:00:01Z",
      evidence,
    };
    receiptPage({ results: [result] }, {}, { status: "VERIFIED" });
    await cells();
    const verified = screen.getByRole("region", { name: "Verification" });
    expect(verified.querySelector("p")?.textContent).toBe("VERIFIED");
    expect(within(verified).getByText(/rest_readback: pass at/)).toBeTruthy();
  });

  it("another client's receipt shows the API's 404 and nothing of that client", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_A);
    render(<ReceiptPage api={fake} id={ACTION_B1} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Not found\./);
    expect(document.body.innerHTML).not.toContain(HASH_B);
  });
});
