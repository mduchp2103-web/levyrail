// Walk 12, finding 2: at 768px the Approvals table is wider than its card (818 against 734), and its
// last column, "Offer ends", showed as "Of" with no sign that it scrolls. It now has the edge shadow
// the Wallets table has (`lr-scroll-cue`). On a phone (640px and below) each row is a card with no
// sideways scroll, so the cue is turned off there. Two workspaces.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");

describe.each([ORG_A, ORG_B])("Approvals in workspace %s", (org) => {
  it("the table carries the scroll cue", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ActionQueue api={fake} />);
    const table = await screen.findByRole("table");
    expect(table.classList.contains("cards")).toBe(true);
    expect(table.classList.contains("lr-scroll-cue")).toBe(true);
  });
});

describe("the cue's CSS", () => {
  it("is turned off for a table of cards at 640px and below, after the cue's own rule", () => {
    const cue = css.indexOf("table.lr-scroll-cue {");
    const off = css.search(
      /@media \(max-width: 640px\) \{\s*table\.cards\.lr-scroll-cue \{\s*background: none;/,
    );
    expect(cue).toBeGreaterThan(-1);
    expect(off).toBeGreaterThan(cue);
  });
});
