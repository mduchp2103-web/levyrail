import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { titleOf } from "../src/page-title.js";
import { navigate } from "../src/router.js";
import { PINNED, sectionGroups } from "../src/sections.js";

/**
 * The sidebar in groups (IA, #278 7744164532): one navigation, each group a list named by its
 * label, groups without a live page left out, every link to a page that exists, the current page
 * marked, and usage with the kill switch apart at the end, one click from every page. Two
 * workspaces: the same sidebar in both.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

const SESSIONS = {
  a: {
    user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: "Ann", email: "a@a.example" },
    org: { id: "00000000-0000-4000-8000-0000000000a1", name: "Workspace A" },
    expires_at: "2030-01-01T00:00:00Z",
  },
  b: {
    user: { id: "00000000-0000-4000-8000-0000000000bb", display_name: "Bo", email: "b@b.example" },
    org: { id: "00000000-0000-4000-8000-0000000000b1", name: "Workspace B" },
    expires_at: "2030-01-01T00:00:00Z",
  },
} as const;

function show(account: "a" | "b") {
  const client = createApiClient(
    (url) => {
      const path = new URL(url instanceof Request ? url.url : url, "http://x").pathname;
      if (path === "/v1/session")
        return Promise.resolve(
          new Response(JSON.stringify(SESSIONS[account]), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
}

const GROUPS = [
  ["Overview", ["Get started"]],
  ["Activity", ["Approvals"]],
  ["Agents", ["Policy", "Budget", "Wallets"]],
  ["Connections", ["Notifications"]],
  ["Reports", ["Report"]],
  ["Settings", ["API keys"]],
] as const;

describe.each(["a", "b"] as const)("the sidebar (workspace %s)", (account) => {
  it("lists each group by name with its pages, then usage and the kill switch", async () => {
    show(account);
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    const nav = within(screen.getByRole("banner")).getByRole("navigation");
    const lists = within(nav).getAllByRole("list");
    expect(lists.map((l) => l.getAttribute("aria-labelledby"))).toEqual(
      GROUPS.map(([label]) => `nav-${label.toLowerCase()}`),
    );
    for (const [i, [label, pages]] of GROUPS.entries()) {
      const list = lists[i];
      expect(list).toBeDefined();
      if (list === undefined) continue;
      const id = list.getAttribute("aria-labelledby") ?? "";
      expect(document.getElementById(id)?.textContent).toBe(label);
      expect(
        within(list)
          .getAllByRole("link")
          .map((a) => a.textContent),
      ).toEqual([...pages]);
    }
    expect(within(nav).queryByText("Clients")).toBeNull();
    // The pinned link is the last of the navigation and in no group.
    const links = within(nav).getAllByRole("link");
    const last = links[links.length - 1];
    expect(last?.textContent).toBe("Usage and kill switch");
    expect(last?.getAttribute("href")).toBe("/usage");
    expect(last?.closest("ul")).toBeNull();
    expect(new Set(links.map((a) => a.getAttribute("href"))).size).toBe(links.length);
  });

  it("marks only the page shown, also after a move, and the pinned link opens the switch", async () => {
    show(account);
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    const nav = within(screen.getByRole("banner")).getByRole("navigation");
    const current = () =>
      within(nav)
        .getAllByRole("link")
        .filter((a) => a.getAttribute("aria-current") === "page")
        .map((a) => a.textContent);
    expect(current()).toEqual(["Approvals"]);
    act(() => {
      navigate("/budget");
    });
    await screen.findByRole("heading", { level: 1, name: "Budget" });
    expect(current()).toEqual(["Budget"]);
    act(() => {
      within(nav).getByRole("link", { name: PINNED.label }).click();
    });
    await screen.findByRole("heading", { level: 1, name: "Usage and kill switch" });
    expect(current()).toEqual(["Usage and kill switch"]);
  });

  it("Members joins Settings only behind its flag", async () => {
    vi.stubEnv("VITE_MEMBERS", "1");
    show(account);
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    const settings = screen.getByRole("list", { name: "Settings" });
    expect(
      within(settings)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["API keys", "Members"]);
  });
});

describe("the route map", () => {
  it("every link leads to a page the app shows, and no group is empty", () => {
    for (const on of [
      { install: false, members: false },
      { install: true, members: true },
    ]) {
      // The members page exists only behind its flag, as in the app.
      if (on.members) vi.stubEnv("VITE_MEMBERS", "1");
      const groups = sectionGroups(on);
      expect(groups.every((g) => g.links.length > 0)).toBe(true);
      for (const link of [...groups.flatMap((g) => g.links), PINNED])
        expect(titleOf(link.to)).not.toBe("Page not found · Levyrail");
    }
    expect(sectionGroups({ install: true, members: false })[0]?.links.map((l) => l.to)).toEqual([
      "/start",
      "/install",
    ]);
    expect(sectionGroups({ install: false, members: false }).map((g) => g.id)).not.toContain(
      "clients",
    );
  });
});

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

describe("group names in the stylesheet", () => {
  it("are hidden only visually in the row, and shown in the column and the ☰ drawer", () => {
    expect(css).toMatch(/\.nav-group-label \{[^}]*clip-path: inset\(50%\)/);
    expect(css).not.toMatch(/\.nav-group-label \{[^}]*display: none/);
    const wide = css.slice(css.indexOf("@media (min-width: 960px)"));
    expect(wide).toMatch(/header nav \.nav-group-label \{[^}]*clip-path: none/);
    expect(css).toMatch(/header nav\[data-open\] \.nav-group-label \{[^}]*clip-path: none/);
  });
});
