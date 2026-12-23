// IA v2 grouped sidebar (C12's nav map, levyrail-ops #4 7857355028 §1 and 7860429603): the
// ungrouped home items, then Agents, Connect, Spend and Organization; items whose page is not live
// are left out, never greyed; a detail page marks the item it sits under; every item has a mark of
// its own. Two workspaces, the same sidebar in both.
import { act, cleanup, queries, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { navigate } from "../src/router.js";

beforeEach(() => {
  window.history.replaceState(null, "", "/approvals");
});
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

async function show(account: "a" | "b") {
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
  await screen.findByRole("heading", { level: 1, name: "Approvals" });
  return within(screen.getByRole("navigation", { name: "Sections" }));
}

/** The groups as drawn: [label or "", link names, hrefs]. */
function groups(nav: ReturnType<typeof within<typeof queries>>) {
  return nav.getAllByRole("list").map((ul) => {
    const id = ul.getAttribute("aria-labelledby");
    const label = id === null ? "" : (document.getElementById(id)?.textContent ?? "");
    const links = within(ul).getAllByRole("link");
    return [label, links.map((l) => l.textContent), links.map((l) => l.getAttribute("href"))];
  });
}

const FLAGS = [
  "VITE_ACTIVITY",
  "VITE_VERIFIED_RATE",
  "VITE_POLICY_TEMPLATES",
  "VITE_MEMBERS",
  "VITE_WEBHOOKS",
];

describe.each(["a", "b"] as const)("the IA v2 sidebar (workspace %s)", (account) => {
  it("flags off: home items, then the groups of the map, no item of a page that is off", async () => {
    for (const f of FLAGS) vi.stubEnv(f, "0");
    vi.stubEnv("VITE_MCP_URL", "");
    const nav = await show(account);
    expect(groups(nav)).toEqual([
      ["", ["Overview", "Approvals", "Get started"], ["/overview", "/approvals", "/start"]],
      ["Agents", ["Policies"], ["/policies"]],
      // No MCP address: the install page has nothing to install, so it is not listed.
      ["Connect", ["Connections"], ["/connections"]],
      ["Spend", ["Budgets", "Wallets", "Reports"], ["/budgets", "/wallets", "/reports"]],
      [
        "Organization",
        ["API keys", "Approval channels"],
        ["/settings/api-keys", "/settings/approval-channels"],
      ],
    ]);
  });

  it("flags on: each page joins its group at its place in the map", async () => {
    for (const f of FLAGS) vi.stubEnv(f, "1");
    vi.stubEnv("VITE_MCP_URL", "https://mcp.example.com");
    const nav = await show(account);
    expect(groups(nav).map(([label, names]) => [label, names])).toEqual([
      ["", ["Overview", "Approvals", "Activity", "Get started"]],
      ["Agents", ["Agents", "Policies", "Policy templates"]],
      ["Connect", ["Connections", "Install"]],
      ["Spend", ["Budgets", "Wallets", "Reports"]],
      ["Organization", ["Members", "API keys", "Webhooks", "Approval channels"]],
    ]);
  });

  it("no two items share a mark, and each item has one", async () => {
    for (const f of FLAGS) vi.stubEnv(f, "1");
    vi.stubEnv("VITE_MCP_URL", "https://mcp.example.com");
    const nav = await show(account);
    const links = nav.getAllByRole("link");
    const marks = links.map((l) => l.querySelector(".lr-nav-icon svg")?.innerHTML ?? "");
    expect(marks.every((m) => m !== "")).toBe(true);
    // The pinned usage link keeps the power mark; the sections all differ from one another.
    const sections = marks.slice(0, -1);
    expect(new Set(sections).size).toBe(sections.length);
  });

  it("one item is current; a detail page marks the item it sits under", async () => {
    vi.stubEnv("VITE_ACTIVITY", "0");
    const nav = await show(account);
    const current = () =>
      nav
        .getAllByRole("link")
        .filter((l) => l.getAttribute("aria-current") === "page")
        .map((l) => l.textContent);
    expect(current()).toEqual(["Approvals"]);
    act(() => {
      navigate("/policies/preview");
    });
    expect(current()).toEqual(["Policies"]);
    act(() => {
      navigate("/actions/00000000-0000-4000-8000-000000000a01");
    });
    expect(current()).toEqual(["Approvals"]);
    act(() => {
      navigate("/settings/approval-channels/email");
    });
    expect(current()).toEqual(["Approval channels"]);
  });

  it("with templates on, the templates page marks only its own item, not Policies too", async () => {
    vi.stubEnv("VITE_POLICY_TEMPLATES", "1");
    const nav = await show(account);
    act(() => {
      navigate("/policies/templates");
    });
    expect(
      nav
        .getAllByRole("link")
        .filter((l) => l.getAttribute("aria-current") === "page")
        .map((l) => l.textContent),
    ).toEqual(["Policy templates"]);
  });

  it("with Activity on, an action page marks Activity", async () => {
    vi.stubEnv("VITE_ACTIVITY", "1");
    const nav = await show(account);
    act(() => {
      navigate("/actions/00000000-0000-4000-8000-000000000a01");
    });
    const current = nav
      .getAllByRole("link")
      .filter((l) => l.getAttribute("aria-current") === "page")
      .map((l) => l.textContent);
    expect(current).toEqual(["Activity"]);
  });
});
