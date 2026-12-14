import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The dashboard UX self-review (#278 7667927629 item 4): tabbing through every screen at 375px
 * found the check boxes and radios outside the cards at 20px (API keys, usage, report, wallets,
 * notifications). On a phone each is a 24px target (WCAG 2.5.8); a pointer keeps 20px. jsdom lays
 * nothing out, so the rules are checked; the sizes were measured in Chromium.
 */
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
);
const phone = [...css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)]
  .map((m) => m[1] ?? "")
  .join("\n");
const outside = css.replace(/@media[^{]*\{[\s\S]*?\n\}/g, "");
const rule = (text: string) =>
  /(?:^|\n|\})\s*input\[type="checkbox"\],\s*input\[type="radio"\]\s*\{([^}]*)\}/.exec(text)?.[1] ??
  "";

describe("check boxes and radios as targets", () => {
  it("are 24px on a phone", () => {
    expect(rule(phone)).toMatch(/width:\s*24px/);
    expect(rule(phone)).toMatch(/height:\s*24px/);
  });

  // Both rules weigh the same, so the later one wins: the phone rule must come after the 20px one
  // (a first version sat in the earlier phone block and changed nothing).
  it("put the phone rule after the 20px one, so it wins", () => {
    const base = css.search(
      /\ninput\[type="checkbox"\],\s*input\[type="radio"\]\s*\{[^}]*width:\s*20px/,
    );
    const blocks = [...css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)];
    const phoneAt = blocks.find((m) => /width:\s*24px/.test(rule(m[1] ?? "")))?.index ?? -1;
    expect(base).toBeGreaterThan(-1);
    expect(phoneAt).toBeGreaterThan(base);
  });

  it("stay 20px with a pointer", () => {
    expect(rule(outside)).toMatch(/width:\s*20px/);
    expect(rule(outside)).toMatch(/height:\s*20px/);
  });
});
