// Every `select` draws its open list and its arrow in our colours (coordinator, ops #5 8167896861
// point 2; cause and rule measured by C12, 8168009874). On Windows, Chromium (Opera, Chrome, Edge)
// paints the open list as a native popup: an `option` with no background of its own lets the
// popup's white through under our light text, so in the dark theme "All" could not be read, and the
// browser's own arrow button showed as a white block. jsdom does no layout and draws no popup, so
// the rules are read from styles.css, as the other style tests do; the dark values come from the
// tokens (v3-dark.css), so one rule serves both themes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const read = (name: string) =>
  readFileSync(join(import.meta.dirname, "..", "src", name), "utf8").replace(/\/\*[^]*?\*\//g, "");
const css = read("styles.css");
/** The body of the top-level rule whose selector list is exactly `selector`. */
const rule = (source: string, selector: string) =>
  source
    .split("}")
    .find((b) => (b.split("{")[0] ?? "").replace(/\s+/g, " ").trim() === selector)
    ?.split("{")[1] ?? "";

describe("a select's open list and arrow are ours", () => {
  it("each option and group is painted with the card colour and the text colour", () => {
    const body = rule(css, "select option, select optgroup");
    expect(body).toMatch(/background-color:\s*var\(--card\)\s*;/);
    expect(body).toMatch(/color:\s*var\(--ink\)\s*;/);
  });

  it("the browser's arrow button is gone and ours is drawn in the text colour, with room for it", () => {
    const body = rule(css, "select:not([multiple]):not([size])");
    expect(body).toMatch(/(^|[;\s])appearance:\s*none\s*;/);
    expect(body).toMatch(/-webkit-appearance:\s*none\s*;/);
    expect(body).toMatch(/background-image:[^;]*currentColor[^;]*currentColor[^;]*;/);
    expect(body).toMatch(/background-repeat:\s*no-repeat\s*;/);
    expect(body).toMatch(/padding-inline-end:\s*36px\s*;/);
    // An image, not a url(): nothing new for the CSP (style-src 'self', img-src).
    expect(body).not.toMatch(/url\(/);
  });

  it("comes after the base field rule, so its background-image is not reset by `background:`", () => {
    const base = css.indexOf(
      'input:not([type="checkbox"]):not([type="radio"]),\nselect,\ntextarea {',
    );
    const ours = css.indexOf("select:not([multiple]):not([size]) {");
    expect(base).toBeGreaterThan(-1);
    expect(ours).toBeGreaterThan(base);
  });

  it("forced colours (Windows High Contrast) get the native control back, in system colours", () => {
    const forced = css.split("@media (forced-colors: active)").slice(1).join("");
    const body = rule(forced.replace(/^\s*\{/, ""), "select:not([multiple]):not([size])");
    expect(body).toMatch(/(^|[;\s])appearance:\s*auto\s*;/);
    expect(body).toMatch(/background-image:\s*none\s*;/);
  });

  it("the dark theme switches the two colours the options use", () => {
    const dark = rule(read("v3-dark.css"), ":root.lr-dark");
    expect(dark).toMatch(/--card:\s*var\(--lr-color-surface\)\s*;/);
    expect(dark).toMatch(/--ink:\s*var\(--lr-color-text\)\s*;/);
  });

  it.each([
    [ORG_A, SITE_A],
    [ORG_B, SITE_B],
  ])(
    "the Approvals site filter, where it was seen, is a one-line select the rule reaches (%s)",
    async (org, site) => {
      const fake = createFakeApi(twoOrgs());
      fake.signInAs(org);
      render(<ActionQueue api={fake} />);
      await screen.findByRole("option", { name: site });
      const filter = screen.getByRole("combobox", { name: /^Site/ });
      expect(filter.tagName).toBe("SELECT");
      expect(filter.hasAttribute("multiple")).toBe(false);
      expect(filter.hasAttribute("size")).toBe(false);
      expect(filter.matches("select:not([multiple]):not([size])")).toBe(true);
    },
  );
});
