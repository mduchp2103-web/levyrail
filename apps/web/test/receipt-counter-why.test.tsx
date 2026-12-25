import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Usage } from "../src/planned-account.js";
import { ReceiptCounter } from "../src/ReceiptCounter.js";

/**
 * A count that could not be read says why in visible text, not only in the abbr's title, which a
 * phone cannot show (C12 8018237785, option b, as the Overview in #2052).
 */
afterEach(cleanup);

describe("ReceiptCounter: the reason is visible", () => {
  it("a failed read reads 'Not available: could not be read just now'", async () => {
    render(<ReceiptCounter api={{ getUsage: () => Promise.reject(new TypeError("network")) }} />);
    const abbr = await screen.findByTitle("This count could not be read just now.");
    expect(abbr.textContent).toBe("Not available");
    expect(abbr.parentElement?.textContent).toBe("Not available: could not be read just now");
  });

  it("an unreadable count says the same", async () => {
    render(
      <ReceiptCounter
        api={{ getUsage: () => Promise.resolve({ actions: { used: -1 } } as unknown as Usage) }}
      />,
    );
    const abbr = await screen.findByTitle("This count could not be read just now.");
    expect(abbr.parentElement?.textContent).toBe("Not available: could not be read just now");
  });
});
