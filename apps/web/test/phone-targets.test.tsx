import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_NOTICE, FAKE_ORGS, createFakeClient } from "../src/dev/fake-client.js";
import { liveCatalog } from "../src/policy-templates-live.js";
import { PolicyTemplates } from "../src/PolicyTemplates.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

// Spec v1: every target on a 375px phone is at least 44px tall. jsdom has no layout, so these
// cases check the structure: each target carries the class whose phone rule holds the 44px.
const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8").replace(
  /\/\*[^]*?\*\//g,
  "",
);
const phone = [...css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)]
  .map((m) => m[1] ?? "")
  .join("\n");
const outside = css.replace(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g, "");

/** The declarations of the phone rule whose whole selector is `selector`. */
function phoneRule(selector: string): string {
  const at = phone.split("}").find((block) => (block.split("{")[0] ?? "").trim() === selector);
  return at?.split("{")[1] ?? "";
}

/** The declarations of the rule outside the phone block whose whole selector is `selector`. */
function outsideRule(selector: string): string {
  const at = outside.split("}").find((block) => (block.split("{")[0] ?? "").trim() === selector);
  return at?.split("{")[1] ?? "";
}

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

/** Every check box and radio in the page's main area sits in a 44px label row. */
async function everyBoxInARow(min: number) {
  const boxes = await waitFor(() => {
    const found = [
      ...(document
        .querySelector("main")
        ?.querySelectorAll<HTMLInputElement>('input[type="checkbox"], input[type="radio"]') ?? []),
    ];
    expect(found.length).toBeGreaterThanOrEqual(min);
    return found;
  });
  for (const box of boxes) expect(box.closest("label")?.classList.contains("tap-row")).toBe(true);
}

describe("the phone rules in styles.css", () => {
  it("a standalone link is 44px tall", () => {
    const go = css.split("}").find((b) => (b.split("{")[0] ?? "").trim() === "a.go") ?? "";
    expect(go).toMatch(/min-height:\s*44px/);
    // In a card's head it does not make the head taller.
    const inHead =
      css.split("}").find((b) => (b.split("{")[0] ?? "").trim() === ".lr-card-actions > a.go") ??
      "";
    expect(inHead).toMatch(/margin-block:\s*-10px/);
  });

  it("a template's name is 44px tall without moving what is around it", () => {
    const rule = phoneRule(".tap-link");
    expect(rule).toMatch(/min-height:\s*44px/);
    expect(rule).toMatch(/padding-block:\s*10px/);
    expect(rule).toMatch(/margin-block:\s*-10px/);
    // A template name is a button with its own reset; the phone rule must outweigh it.
    expect(phoneRule(".template-choice > .template-choice-button.tap-link")).toMatch(
      /min-height:\s*44px/,
    );
  });

  it("a check box or radio row is 44px tall, the box staying 24px", () => {
    const rule = phoneRule(".tap-row");
    expect(rule).toMatch(/display:\s*flex/);
    expect(rule).toMatch(/align-items:\s*center/);
    expect(rule).toMatch(/min-height:\s*44px/);
    expect(phone).toMatch(/input\[type="checkbox"\],\s*input\[type="radio"\]\s*\{[^}]*24px/);
  });

  it("a wallet address is short at every width (the table squeezes it on a desktop too), the full value hidden for readers only", () => {
    const hidden = outsideRule(".wallet-address-full");
    expect(hidden).toMatch(/position:\s*absolute/);
    expect(hidden).toMatch(/clip-path:\s*inset\(50%\)/);
    const short = outsideRule(".wallet-address::before");
    expect(short).toMatch(/content:\s*attr\(data-short\)\s*\/\s*""/);
    expect(outsideRule(".wallet-address")).toMatch(/white-space:\s*nowrap/);
    expect(phone).not.toMatch(/\.wallet-address/);
  });

  it("leaves the desktop as it was: the tap classes have no rule outside the phone block", () => {
    expect(outside).not.toMatch(/\.tap-link|\.tap-row/);
  });
});

describe("the targets carry the class", () => {
  for (const org of [A, B])
    it(`/overview: both "See all" links (${org === A ? "workspace A" : "workspace B"})`, async () => {
      open("/overview", org);
      const links = await screen.findAllByRole("link", { name: "See all" });
      expect(links).toHaveLength(2);
      // `go`: the dashboard's standalone link, 44px tall on every screen (touch-targets.test.tsx).
      for (const link of links) expect(link.classList.contains("go")).toBe(true);
    });

  it("/policies/templates: every template name", () => {
    render(<PolicyTemplates catalog={liveCatalog} onReview={() => undefined} />);
    const list = document.querySelector(".template-list");
    if (!(list instanceof HTMLElement)) throw new Error("no template list");
    const names = within(list).getAllByRole("button");
    expect(names.length).toBeGreaterThanOrEqual(3);
    for (const name of names) expect(name.classList.contains("tap-link")).toBe(true);
  });

  for (const org of [A, B]) {
    const who = org === A ? "workspace A" : "workspace B";
    it(`/settings/general: the alert check boxes (${who})`, async () => {
      open("/settings/general", org);
      await screen.findByText("Spending fast: on");
      await everyBoxInARow(5);
    });

    it(`/settings/approval-channels: every check box, in the table too (${who})`, async () => {
      open("/settings/approval-channels", org);
      await everyBoxInARow(2);
      const inTable = document.querySelectorAll('main td input[type="checkbox"]');
      expect(inTable.length).toBeGreaterThan(0);
    });

    it(`/wallets: the radios and the "no limit" check box (${who})`, async () => {
      open("/wallets", org);
      await screen.findByText("No limit of any kind");
      await everyBoxInARow(3);
    });

    it(`/reports: the accent colour check box (${who})`, async () => {
      open("/reports", org);
      const box = await screen.findByRole("checkbox", { name: "Use an accent colour" });
      expect(box.closest("label")?.classList.contains("tap-row")).toBe(true);
    });
  }

  it("/settings/api-keys: the sandbox check box", async () => {
    open("/settings/api-keys", A);
    const box = await screen.findByRole("checkbox", { name: "Sandbox key" });
    expect(box.closest("label")?.classList.contains("tap-row")).toBe(true);
  });
});

describe("the wallet address column", () => {
  const WALLETS = {
    [A]: "0x00000000000000000000000000000000000a0001",
    [B]: "0x00000000000000000000000000000000000b0001",
  } as const;
  const SHORT = { [A]: "0x0000…0001", [B]: "0x0000…0001" } as const;

  for (const org of [A, B])
    it(`shows the first 6 and last 4 characters, the full value in title and for readers (${org === A ? "workspace A" : "workspace B"})`, async () => {
      open("/wallets", org);
      const full = WALLETS[org];
      const code = await waitFor(() => {
        const c = document.querySelector<HTMLElement>(`code.wallet-address[title="${full}"]`);
        if (c === null) throw new Error("no wallet address yet");
        return c;
      });
      expect(code.dataset.short).toBe(SHORT[org]);
      expect(code.querySelector(".wallet-address-full")?.textContent).toBe(full);
      // The other workspace's wallet is not on this page.
      const other = org === A ? WALLETS[B] : WALLETS[A];
      expect(document.querySelector(`code.wallet-address[title="${other}"]`)).toBeNull();
      // A reader and a copy get the full value only: the short form is drawn by CSS.
      expect(code.closest("th")?.textContent).toBe(full);
    });

  for (const org of [A, B])
    it(`a tap shows the whole address, so a look-alike can be told apart (${org === A ? "workspace A" : "workspace B"})`, async () => {
      open("/wallets", org);
      const full = WALLETS[org];
      const toggle = await waitFor(() => {
        const b = document.querySelector<HTMLButtonElement>("button.wallet-address-toggle");
        if (b === null) throw new Error("no toggle yet");
        return b;
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.querySelector("code.wallet-address")?.getAttribute("title")).toBe(full);
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      // The open state draws the whole value, at every width.
      const shown = outsideRule(
        '.wallet-address-toggle[aria-expanded="true"] .wallet-address-full',
      );
      expect(shown).toMatch(/position:\s*static/);
      expect(shown).toMatch(/clip-path:\s*none/);
      expect(
        outsideRule('.wallet-address-toggle[aria-expanded="true"] .wallet-address::before'),
      ).toMatch(/content:\s*none/);
    });
});
