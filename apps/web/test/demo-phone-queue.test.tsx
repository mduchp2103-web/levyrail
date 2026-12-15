import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

/**
 * The screens of the demo videos on a 375px phone (#278 7667927629, item 1). jsdom lays nothing
 * out, so the layout is checked through the rules of styles.css and the markup they rely on; the
 * look itself was checked in a browser at 360 and 375px. Two workspaces.
 */
afterEach(cleanup);

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
);
/** The bodies of every `@media (max-width: 640px)` block, joined. */
const phone = [...css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)]
  .map((m) => m[1] ?? "")
  .join("\n");
/** The declarations of every rule inside the phone blocks whose selector is `selector`. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...phone.matchAll(new RegExp(`(?:^|\\n|,)\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))]
    .map((m) => m[1] ?? "")
    .join("\n");
}

describe("phone header: the logo, Clients and Sign out on one row", () => {
  it("tightens the gaps and the two buttons so 360px holds them (16+44+106+88+98 and gaps did not)", () => {
    expect(rule("header")).toMatch(/column-gap:\s*8px/);
    expect(rule("header")).toMatch(/padding:\s*8px 12px 0/);
    expect(rule("header > a:first-child")).toMatch(/gap:\s*8px/);
    expect(phone).toMatch(
      /header \.account button,\s*header \.client-picker > button\s*\{[^}]*padding:\s*10px 12px/,
    );
  });
});

describe.each([
  { org: ORG_A, site: SITE_A, other: SITE_B },
  { org: ORG_B, site: SITE_B, other: SITE_A },
])("phone queue, workspace $org", ({ org, site, other }) => {
  async function queue() {
    const api = createFakeApi(twoOrgs());
    api.signInAs(org);
    render(<ActionQueue api={api} />);
    await screen.findByText(site, { selector: "td" });
    expect(document.body.innerHTML).not.toContain(other);
    return screen.getByRole("table");
  }

  it("names each cell with its column, so a card on a phone can show the name", async () => {
    const table = await queue();
    expect(table.classList.contains("cards")).toBe(true);
    const heads = within(table)
      .getAllByRole("columnheader")
      .map((th) => th.textContent);
    const [first] = within(table).getAllByRole("row").slice(1);
    const labels = within(first as HTMLElement)
      .getAllByRole("cell")
      .map((td) => td.getAttribute("data-label"));
    expect(labels).toEqual(heads);
  });

  it("puts the two filters in one group that a phone stacks", async () => {
    await queue();
    const group = screen.getByLabelText(/^State/).closest(".filters");
    expect(group).not.toBeNull();
    expect(group?.contains(screen.getByLabelText(/^Site/))).toBe(true);
  });
});

describe("phone queue rules", () => {
  it("shows a card per row, each value after its column's name, the header row kept for readers", () => {
    expect(rule("table.cards thead")).toMatch(/clip-path:\s*inset\(50%\)/);
    expect(rule("table.cards tr")).toMatch(/border:\s*1px solid var\(--line\)/);
    expect(rule("table.cards td::before")).toMatch(/content:\s*attr\(data-label\)/);
    expect(rule("table.cards td:first-child::before")).toMatch(/content:\s*none/);
  });

  it("stacks each filter on its own line, full width, without the inline margin", () => {
    expect(rule(".filters label")).toMatch(/display:\s*block/);
    expect(rule(".filters label > select")).toMatch(/width:\s*100%/);
    expect(rule(".filters label > select")).toMatch(/margin:\s*4px 0 0/);
  });
});
