import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AccountMenu } from "../src/ui/AccountMenu.js";

afterEach(cleanup);

const LINKS = [
  { href: "/settings", label: "Settings" },
  { href: "/keys", label: "API keys" },
];

describe("AccountMenu", () => {
  it("the button is named for the person, shows initials, and opens the panel on the first item", () => {
    render(<AccountMenu name="Ada Lane" links={LINKS} onSignOut={() => undefined} />);
    const button = screen.getByRole("button", { name: "Account: Ada Lane" });
    expect(button.textContent).toContain("AL");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const panel = screen.getByRole("group", { name: "Account" });
    expect(document.activeElement).toBe(within(panel).getByRole("link", { name: "Settings" }));
  });

  it("sign out is inside the panel, last, and calls onSignOut once", () => {
    let out = 0;
    render(
      <AccountMenu
        name="Ada Lane"
        detail="ada@example.test"
        links={LINKS}
        onSignOut={() => {
          out++;
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Account:/ }));
    const panel = screen.getByRole("group", { name: "Account" });
    expect(within(panel).getByText("ada@example.test")).toBeTruthy();
    const signOut = within(panel).getByRole("button", { name: "Sign out" });
    expect(panel.lastElementChild).toBe(signOut);
    fireEvent.click(signOut);
    expect(out).toBe(1);
    expect(screen.getByRole("button", { name: /Account:/ }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  it("Escape closes it and returns the focus; a press outside or Tab out closes it", () => {
    render(
      <>
        <p>Outside</p>
        <AccountMenu name="Ada Lane" links={LINKS} onSignOut={() => undefined} />
        <a href="/next">Next</a>
      </>,
    );
    const button = screen.getByRole("button", { name: /Account:/ });
    fireEvent.click(button);
    fireEvent.keyDown(document.activeElement ?? button, { key: "Escape" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    fireEvent.pointerDown(screen.getByText("Outside"));
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    const signOut = screen.getByRole("button", { name: "Sign out" });
    fireEvent.blur(signOut, { relatedTarget: screen.getByRole("link", { name: "Next" }) });
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("with no links, the panel holds who is signed in and Sign out only", () => {
    render(<AccountMenu name="ada@example.test" onSignOut={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: /Account:/ }));
    const panel = screen.getByRole("group", { name: "Account" });
    expect(within(panel).queryAllByRole("link")).toHaveLength(0);
    expect(panel.querySelector("ul")).toBeNull();
  });

  it("account.css: tokens only; the button and each item one tap target; motion off when reduced", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "account.css"), "utf8");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(css).toMatch(
      /\.lr-account-button\.lr-account-button\s*\{[^}]*height:\s*var\(--lr-tap-target\)/,
    );
    expect(css).toMatch(
      /\.lr-account-item\.lr-account-item\s*\{[^}]*min-height:\s*var\(--lr-tap-target\)/,
    );
    // styles.css paints every hovered button dark: the account button keeps its own surfaces.
    expect(css).toMatch(
      /\.lr-account-button\.lr-account-button:hover\s*\{[^}]*background:\s*var\(--lr-color-surface-sunken\)/,
    );
    expect(css).toMatch(
      /\.lr-account-button\.lr-account-button\[aria-expanded="true"\]\s*\{[^}]*background:\s*var\(--lr-color-surface-sunken\)/,
    );
    expect(css).toMatch(
      /prefers-reduced-motion: reduce\)\s*\{\s*\.lr-account-panel\s*\{\s*animation:\s*none/,
    );
  });
});
