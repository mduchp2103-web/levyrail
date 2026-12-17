import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The phone header with the Clients list open (#278 7667927629 items 1 and 4): what the picker
 * opens goes on lines of its own under the header's row, so the Clients button keeps its place
 * beside Sign out and Sign out stays on the row. jsdom lays nothing out, so the rules are checked
 * here; the layout was checked in Chromium at 375px with the list loading, failed and open.
 */
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
);
const phone = [...css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)]
  .map((m) => m[1] ?? "")
  .join("\n");
const body = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...phone.matchAll(new RegExp(`(?:^|\\n|,)\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))]
    .map((m) => m[1] ?? "")
    .join("\n");
};

describe("phone header with the Clients list open", () => {
  it("lets the picker's parts join the header's row, so its button stays on it", () => {
    expect(body("header .client-picker")).toMatch(/display:\s*contents/);
  });

  it("puts everything the picker opens in a sheet fixed to the bottom of the screen", () => {
    const rule = body("header .client-sheet");
    expect(rule).toMatch(/position:\s*fixed/);
    expect(rule).toMatch(/bottom:\s*0/);
  });

  it("pushes Clients to the right, and hides Sign out while the drawer is closed", () => {
    expect(phone).not.toMatch(/header \.account button\s*\{[^}]*margin-left:\s*auto/);
    expect(body("header .client-picker > :first-child")).toMatch(/margin-left:\s*auto/);
    expect(body("header nav:not([data-open]) ~ .account > .sign-out")).toMatch(/display:\s*none/);
  });

  it("keeps those lines after who is signed in (order 5), not before", () => {
    expect(body("header .account span")).toMatch(/order:\s*5/);
  });
});
