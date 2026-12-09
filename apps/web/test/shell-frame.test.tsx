// The signed-in frame (Điều phối 7556206049 item 2): the landing's mark beside the name, the
// sections and the account in one banner, a column on a wide screen, one scrolling row on a
// phone, and who is signed in where still shown on a phone. Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

const session = (org: string) => ({
  user: { id: `u-${org}`, display_name: `User ${org}`, email: `user@${org}.example` },
  org: { id: `org-${org}`, name: `Client ${org.toUpperCase()}` },
  expires_at: "2026-12-01T08:00:00Z",
  locked: false,
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function client(body: unknown) {
  return createApiClient(
    (url: RequestInfo | URL) =>
      (url instanceof Request ? url.url : url.toString()).endsWith("/v1/session")
        ? Promise.resolve(json(200, body))
        : Promise.reject(new TypeError("network")),
    () => "__Host-levyrail_csrf=csrf",
  );
}
const noHumanCheck = () => Promise.reject(new Error("not used"));

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

describe.each(["a", "b"])("the signed-in frame (workspace %s)", (org) => {
  it("shows the mark beside the name, which stays the link's whole name", async () => {
    render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Sign out" });
    const banner = within(screen.getByRole("banner"));
    const home = banner.getByRole("link", { name: "Levyrail" });
    const mark = home.querySelector("svg");
    expect(mark?.getAttribute("aria-hidden")).toBe("true");
    banner.getByRole("navigation");
    banner.getByText(`Signed in as user@${org}.example · Client ${org.toUpperCase()}`);
  });

  it("puts the banner and the page side by side in one frame", async () => {
    render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Sign out" });
    const frame = screen.getByRole("banner").parentElement;
    expect(frame?.className).toBe("shell");
    expect(frame?.contains(screen.getByRole("main"))).toBe(true);
  });
});

describe("the frame's layout rules", () => {
  it("a column from 960px, the sections stacked and the account at the bottom", () => {
    const wide = /@media \(min-width: 960px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(wide).toMatch(/\.shell \{[^}]*grid-template-columns: 248px minmax\(0, 1fr\)/);
    expect(wide).toMatch(/header nav \{[^}]*flex-direction: column/);
    expect(wide).toMatch(/header \.account \{[^}]*margin: auto 0 0/);
  });

  it("on a phone the sections scroll in one row and who is signed in stays visible", () => {
    expect(css).toMatch(/header nav \{[^}]*overflow-x: auto/);
    const phone = [...css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1] ?? "")
      .join("\n");
    expect(phone).toMatch(/header \.account span \{[^}]*flex: 1 0 100%/);
    expect(phone).not.toMatch(/header \.account span \{[^}]*display: none/);
  });
});
