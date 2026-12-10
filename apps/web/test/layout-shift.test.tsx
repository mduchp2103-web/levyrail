// Text that jumps while a page loads (#278 7591396176, measured in Chromium on app.levyrail.com).
// - Sign-in: the "Levyrail / Loading…" card becomes the sign-in form, then the provider buttons
//   arrive. A vertically centred card moved its top edge at both steps (CLS 0.028 on a desktop,
//   0.039 on a 1280×640 laptop). The card now hangs from a fixed top and the links sit at the
//   bottom of the page, so a growing card moves nothing on screen (CLS 0.000).
// - Approvals: the Site filter grew from "All" to a site id when the actions came, wrapped on a
//   phone and pushed the list down (CLS 0.080 on a 390px phone). It is now wide enough for a site id
//   from the start (0.008), and still fits a 320px phone (no sideways scroll).
// The layout itself runs in a browser, not in jsdom: these cases pin the rules that do it.
// Two-tenant data: the filter is checked with each of two workspaces.
import { cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8").replace(
  /\/\*[^]*?\*\//g,
  "",
);
/** The declarations of the first top-level rule whose whole selector is `selector`. */
function rule(selector: string): string {
  const at = css.split("}").find((block) => (block.split("{")[0] ?? "").trim() === selector);
  return at?.split("{")[1] ?? "";
}

describe("the sign-in card does not move what is on screen as it grows", () => {
  it("hangs from the top of the page instead of being centred", () => {
    expect(rule(".auth")).toMatch(/justify-content:\s*flex-start/);
    expect(rule(".auth")).not.toMatch(/justify-content:\s*center/);
  });

  it("keeps the links below at the bottom of the page", () => {
    expect(rule(".auth-foot")).toMatch(/margin-top:\s*auto/);
  });
});

describe("the Site filter of the approvals does not grow when the actions come", () => {
  it("is wide enough for a site id before any is loaded, and no wider than the page", () => {
    expect(rule("select.site-filter")).toMatch(/(^|[;\s])width:\s*22em/);
    // A min-width would beat `max-width: 100%` and scroll a 320px or 360px phone sideways.
    expect(rule("select.site-filter")).not.toMatch(/min-width/);
    expect(rule("select")).toMatch(/max-width:\s*100%/);
  });

  it.each([
    [ORG_A, SITE_A],
    [ORG_B, SITE_B],
  ])("carries that width while loading and once loaded (%s)", async (org, site) => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ActionQueue api={fake} />);
    const filter = screen.getByRole("combobox", { name: /^Site/ });
    expect(filter.classList).toContain("site-filter");
    await screen.findByRole("option", { name: site });
    expect(screen.getByRole("combobox", { name: /^Site/ }).classList).toContain("site-filter");
  });
});
