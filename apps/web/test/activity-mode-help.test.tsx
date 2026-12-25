// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Activity } from "../src/Activity.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe.each([ORG_A, ORG_B])("Activity in org %s", (org) => {
  it("says under the table what each Mode word means (walk 4, finding 8)", async () => {
    window.history.replaceState(null, "", "/activity");
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<Activity api={fake} />);
    await screen.findByRole("columnheader", { name: "Mode" });
    const help = await screen.findByText(/^Mode:/);
    expect(help.textContent).toMatch(/delegated means your own agent ran the action/);
    expect(help.textContent).toMatch(/managed means Levyrail ran it/);
    expect(help.textContent).toMatch(/sandbox is a test action, not signed\.$/);
    // ADR-018: sandbox actions are "not signed in v1"; "never" would promise more (C9 8025390279).
    expect(help.textContent).not.toMatch(/never/);
    expect(help.closest("table")).toBeNull();
  });

  it.each([
    ["the read fails", () => Promise.reject(new Error("network")), "Could not load the actions."],
    [
      "the list is empty",
      () => Promise.resolve({ data: [], next_cursor: null }),
      "No actions yet.",
    ],
  ])(
    "says nothing about Mode when %s: there is no column to explain (C7 S1)",
    async (_, read, text) => {
      window.history.replaceState(null, "", "/activity");
      render(<Activity api={{ listActions: read }} />);
      await screen.findByText(text);
      expect(screen.queryByText(/^Mode:/)).toBeNull();
    },
  );
});

describe("the help line's measure", () => {
  it("is at most 70 characters wide, so it reads in one sweep at 1440 (C12 S1)", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    const rule = /\.activity-mode-help \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/max-inline-size:\s*70ch/);
  });
});
