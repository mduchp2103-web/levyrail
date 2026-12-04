// The currency box asks for what the contract accepts: exactly three letters
// (packages/contracts/src/api/common.ts `Currency`), so a code the server would refuse with
// `400 validation_failed` never leaves the form (the real route, apps/api/src/routes/budget.ts).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { Budget } from "../src/Budget.js";
import type { BudgetApi } from "../src/budget.js";

afterEach(cleanup);

describe("the currency box matches the contract", () => {
  // "USDT" and "USDOLLAR" are the cases the old `{3,10}` pattern let through (red before the fix);
  // the others stay refused either way.
  it.each(["US", "USDT", "USDOLLAR", "U5D", "u s"])(
    "keeps 'Show this budget' disabled for %j",
    async (typed) => {
      const getBudget = vi.fn<BudgetApi["getBudget"]>(() =>
        Promise.reject(new ApiProblem({ status: 400, code: "validation_failed" })),
      );
      render(<Budget api={{ getBudget }} />);
      const button = await screen.findByRole("button", { name: "Show this budget" });
      fireEvent.change(screen.getByLabelText("Currency"), { target: { value: typed } });
      expect(button).toHaveProperty("disabled", true);
      fireEvent.click(button);
      expect(getBudget).toHaveBeenCalledTimes(1); // only the first read, without a currency
    },
  );
});
