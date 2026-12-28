// F8-13 (C8): the cost table's column hints said "The most this could cost" (Estimated) and
// "Computed from the provider's usage" (Metered), also when the cell's basis is the customer's
// estimate or report. The cell names its basis; the hint now says only when the value was set and
// points at the cell. Two receipts, each in its own currency.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CostTable } from "../src/CostTable.js";

afterEach(cleanup);

const title = (name: string) => screen.getByRole("columnheader", { name }).getAttribute("title");

describe.each(["USD", "EUR"])("the cost columns of a receipt in %s", (currency) => {
  it("say when each value was set, and leave the basis to the cell", () => {
    render(
      <CostTable cost={{ currency, lines: [], total: { state: "pending", known_micros: "0" } }} />,
    );
    expect(title("Estimated")).toBe("Set before it ran; the cell says on what basis");
    expect(title("Metered")).toBe("Measured after it ran; the cell says on what basis");
    for (const name of ["Estimated", "Metered"]) {
      expect(title(name)).not.toMatch(/most this could cost|provider/);
    }
  });
});
