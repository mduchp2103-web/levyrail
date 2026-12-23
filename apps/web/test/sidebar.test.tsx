import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { navigate } from "../src/router.js";

/**
 * The sidebar in groups (IA, #278 7744164532): one navigation, each group a list named by its
 * label, groups without a live page left out, every link to a page that exists, the current page
 * marked, and usage with the kill switch apart at the end, one click from every page. Two
 * workspaces: the same sidebar in both.
 */
// IA v2: Approvals has its own path; `/` is the Overview.
beforeEach(() => {
  window.history.replaceState(null, "", "/approvals");
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/approvals");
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
  ["", ["Overview", "Approvals", "Get started"]],
  ["Agents", ["Policies"]],
  ["Connect", ["Connections", "Install"]],
  ["Spend", ["Budgets", "Wallets", "Reports"]],
  ["Organization", ["API keys", "Approval channels"]],
] as const;

describe.each(["a", "b"] as const)("the sidebar (workspace %s)", (account) => {
  it("lists each group by name with its pages, then usage and the kill switch", async () => {
    show(account);
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    const nav = within(screen.getByRole("banner")).getByRole("navigation");
    const lists = within(nav).getAllByRole("list");
    expect(lists.map((l) => l.getAttribute("aria-labelledby"))).toEqual(
      GROUPS.map(([label]) => (label === "" ? null : `lr-nav-${label.toLowerCase()}`)),
    );
    for (const [i, [label, pages]] of GROUPS.entries()) {
      const list = lists[i];
      expect(list).toBeDefined();
      if (list === undefined) continue;
      const id = list.getAttribute("aria-labelledby") ?? "";
      if (label !== "") expect(document.getElementById(id)?.textContent).toBe(label);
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
    expect(last?.getAttribute("href")).toBe("/settings/general");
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
      navigate("/budgets");
    });
    await screen.findByRole("heading", { level: 1, name: "Budget" });
    expect(current()).toEqual(["Budgets"]);
    act(() => {
      within(nav).getByRole("link", { name: "Usage and kill switch" }).click();
    });
    await screen.findByRole("heading", { level: 1, name: "Usage and kill switch" });
    expect(current()).toEqual(["Usage and kill switch"]);
  });

  it("Members joins Settings only behind its flag", async () => {
    vi.stubEnv("VITE_MEMBERS", "1");
    show(account);
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    const settings = screen.getByRole("list", { name: "Organization" });
    expect(
      within(settings)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Members", "API keys", "Approval channels"]);
  });
});

describe("every link of the sidebar", () => {
  it.each(["a", "b"] as const)(
    "workspace %s: leads to a page the app shows, flags on",
    async (account) => {
      vi.stubEnv("VITE_MEMBERS", "1");
      vi.stubEnv("VITE_MCP_URL", "https://mcp.example");
      show(account);
      await screen.findByRole("heading", { level: 1, name: "Approvals" });
      const nav = within(screen.getByRole("banner")).getByRole("navigation");
      const links = within(nav).getAllByRole("link");
      expect(links.map((a) => a.textContent)).toContain("Install");
      expect(links.map((a) => a.textContent)).toContain("Members");
      for (const link of links) {
        act(() => {
          link.click();
        });
        const h1 = await screen.findByRole("heading", { level: 1 });
        expect(h1.textContent).not.toBe("Page not found");
        expect(window.location.pathname).toBe(link.getAttribute("href"));
      }
    },
  );
});

const shellCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "src", "ui", "shell.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

describe("group names in the stylesheet", () => {
  it("are hidden only visually in the row, and shown in the column and the ☰ drawer", () => {
    const rail =
      /@media \(min-width: 960px\) and \(max-width: 1099px\) \{([\s\S]*?)\n\}/.exec(
        shellCss,
      )?.[1] ?? "";
    expect(rail).toMatch(
      /\.lr-app-side \.lr-nav-group-label\.lr-nav-group-label,[^{]*\{[^}]*clip-path: inset\(50%\)/,
    );
    expect(shellCss.replace(rail, "")).not.toMatch(/\.lr-nav-group-label[^{]*\{[^}]*clip-path/);
    expect(shellCss).not.toMatch(/\.lr-nav-group-label[^{]*\{[^}]*display: none/);
  });
});

describe("the pinned link in the column", () => {
  it("sticks to the foot of the sidebar, on its own background, so short screens keep it in view", () => {
    const rule = /\n\.lr-nav-pinned \{([^}]*)\}/.exec(shellCss)?.[1] ?? "";
    expect(rule).toMatch(/position: sticky/);
    expect(rule).toMatch(/bottom: calc\(-1 \* var\(--lr-space-1\)\)/);
    expect(rule).toMatch(/background: var\(--lr-color-surface\)/);
  });
});
