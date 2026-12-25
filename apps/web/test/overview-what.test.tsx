// Walk 5, finding 1: the Overview says what the product does, in one line under its title, present
// on the first paint (no read decides it, so nothing below moves). Two tenants.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Overview } from "../src/Overview.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

/** Every read is still out: the line must not wait for any of them. */
const never = () => new Promise<never>(() => undefined);
const pending = {
  verifiedRates: never,
  listActions: never,
  getBudget: never,
  getOnboarding: never,
};

describe.each([ORG_A, ORG_B])("Overview in org %s", (org) => {
  it("says what Levyrail does right under the title, before any read answers", () => {
    render(<Overview api={pending} who={`${org}:u`} />);
    const h1 = screen.getByRole("heading", { level: 1, name: "Overview" });
    const line = h1.nextElementSibling;
    expect(line?.tagName).toBe("P");
    expect(line?.textContent).toBe(
      "Approve what your agents do, check the result at the source, and keep a signed receipt.",
    );
  });
});

describe("the line's measure", () => {
  it("is at most 70 characters wide (C12 S1 on #2082)", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    const rule = /\.overview-what \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/max-inline-size:\s*70ch/);
  });
});
