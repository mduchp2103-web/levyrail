import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_NOTICE, FAKE_ORGS, createFakeClient } from "../src/dev/fake-client.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

// A 375px phone: the settings sections wrap to a second line instead of scrolling out of sight, and
// the kill switch's reason box is as wide as its button. jsdom has no layout, so these cases check
// that each element carries the class whose phone rule does it, and that the rule is there.
const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8").replace(
  /\/\*[^]*?\*\//g,
  "",
);
const PHONE = /@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g;
const phone = [...css.matchAll(PHONE)].map((m) => m[1] ?? "").join("\n");
const outside = css.replace(PHONE, "");

/** The declarations of every rule in `text` whose whole selector is `selector`. */
function rules(text: string, selector: string): string[] {
  return text
    .split("}")
    .filter((block) => (block.split("{").at(-2) ?? "").trim() === selector)
    .map((block) => block.split("{").at(-1) ?? "");
}

const phoneRule = (selector: string) => rules(phone, selector).join("\n");

const [A, B] = FAKE_ORGS;

function open(path: string, org: (typeof FAKE_ORGS)[number]) {
  window.history.replaceState(null, "", path);
  render(
    <Root
      client={createFakeClient(org)}
      notice={FAKE_NOTICE}
      humanCheck={() => Promise.reject(new Error("unused"))}
    />,
  );
}

describe("the settings sections on a phone", () => {
  it("wrap to a second line: nothing scrolls out of sight and no fade hides a section", () => {
    const nav = phoneRule(".lr-settings-nav");
    expect(nav).toMatch(/flex-wrap:\s*wrap/);
    expect(nav).toMatch(/overflow-x:\s*visible/);
    expect(nav).toMatch(/mask-image:\s*none/);
    expect(phoneRule(".lr-settings-nav ul")).toMatch(/flex-wrap:\s*wrap/);
  });

  it("each section stays 44px tall on a phone", () => {
    // The 44px is set below 960px, which takes in the phone; the phone rule does not undo it.
    expect(rules(outside, ".lr-settings-nav a.go").some((r) => /min-height:\s*44px/.test(r))).toBe(
      true,
    );
    expect(phoneRule(".lr-settings-nav a.go")).not.toMatch(/min-height/);
  });

  it.each([A, B])("are drawn in the strip the phone rule targets (org %s)", async (org) => {
    open("/settings/approval-channels", org);
    const nav = await screen.findByRole("navigation", { name: "Settings" });
    expect(nav.classList.contains("lr-settings-nav")).toBe(true);
    const links = within(nav).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual(
      expect.arrayContaining(["Profile", "General", "Approval channels", "API keys"]),
    );
    for (const link of links) {
      expect(link.classList.contains("go")).toBe(true);
      expect(link.closest("ul")?.closest(".lr-settings-nav")).toBe(nav);
    }
  });
});

describe("the kill switch's reason on a phone", () => {
  it("is as wide as the form, the button under it included", () => {
    expect(phoneRule(".lr-switch-form > label")).toMatch(/display:\s*block/);
    const input = phoneRule('.lr-switch-form > label > input:not([type="checkbox"])');
    expect(input).toMatch(/width:\s*100%/);
    expect(input).toMatch(/box-sizing:\s*border-box/);
    expect(input).toMatch(/margin-inline:\s*0/);
    // The button's own right margin would leave it 6px short of the box above it.
    expect(phoneRule(".lr-switch-form > button")).toMatch(/margin-inline-end:\s*0/);
  });

  it("keeps its desktop look: no rule outside the phone block", () => {
    expect(outside).not.toContain(".lr-switch-form");
  });

  it.each([A, B])("sits in the form the phone rule targets (org %s)", async (org) => {
    open("/settings/general", org);
    const section = await screen.findByRole("region", { name: "Kill switch" });
    const reason = await waitFor(() =>
      within(section).getByRole("textbox", {
        name: /Reason \(required, kept in the audit trail\)/,
      }),
    );
    const form = reason.closest("form");
    expect(form?.classList.contains("lr-switch-form")).toBe(true);
    expect(reason.parentElement?.tagName).toBe("LABEL");
    expect(reason.parentElement?.parentElement).toBe(form);
    expect(within(form as HTMLElement).getByRole("button").textContent).toMatch(/^(Pause|Resume) /);
  });
});
