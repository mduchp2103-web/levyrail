// IA v2 PR2, the Settings hub (brief 7857064738 point 5, C12's map 7857355028 §3): two scopes,
// Account and Organization, never mixed; a section with no API is not listed; General carries
// the organization's name, ID (with copy) and plan; Profile shows who is signed in. Two
// workspaces: each sees only its own.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { OrganizationCard } from "../src/SettingsHub.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/approvals");
  document.title = "Levyrail";
});

const SESSIONS = {
  a: {
    user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: "Ann", email: "a@a.example" },
    org: { id: "00000000-0000-4000-8000-0000000000a1", name: "Workspace A" },
    expires_at: "2030-01-01T00:00:00Z",
  },
  b: {
    user: { id: "00000000-0000-4000-8000-0000000000bb", display_name: null, email: "b@b.example" },
    org: { id: "00000000-0000-4000-8000-0000000000b1", name: "Workspace B" },
    expires_at: "2030-01-01T00:00:00Z",
  },
} as const;
const PLAN = { a: "free", b: "agency" } as const;
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );

function open(path: string, account: "a" | "b", usage: "ok" | "fails" = "ok") {
  window.history.replaceState(null, "", path);
  const asked: string[] = [];
  const client = createApiClient(
    (url, init) => {
      const key = `${init?.method ?? "GET"} ${new URL(url instanceof Request ? url.url : url, "http://x").pathname}`;
      asked.push(key);
      if (key === "GET /v1/session") return json(200, SESSIONS[account]);
      if (key === "GET /v1/usage")
        return usage === "fails"
          ? json(500, { code: "internal" })
          : json(200, {
              plan: PLAN[account],
              day: "2026-12-23",
              actions: { limit: 100, used: 3, remaining: 97, resets_at: "2026-12-24T00:00:00Z" },
            });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return asked;
}
const hub = () => screen.findByRole("navigation", { name: "Settings" });
const names = (list: HTMLElement) =>
  within(list)
    .getAllByRole("link")
    .map((a) => [a.textContent, a.getAttribute("href")]);

describe.each(["a", "b"] as const)("workspace %s", (account) => {
  it("the hub lists Account and Organization apart, with only the sections that have an API", async () => {
    open("/settings/general", account);
    const nav = await hub();
    const [mine, org] = within(nav).getAllByRole("list");
    if (!mine || !org) throw new Error("two lists expected");
    expect(within(nav).queryAllByRole("heading")).toEqual([]);
    expect(within(nav).getByRole("list", { name: "Account" })).toBe(mine);
    expect(within(nav).getByRole("list", { name: "Organization" })).toBe(org);
    expect(names(mine)).toEqual([["Profile", "/account/profile"]]);
    expect(names(org)).toEqual([
      ["General", "/settings/general"],
      ["Approval channels", "/settings/approval-channels"],
      ["API keys", "/settings/api-keys"],
    ]);
    for (const hidden of [/sign-in/i, /sessions/i, /data/i, /danger/i])
      expect(within(nav).queryByRole("link", { name: hidden })).toBeNull();
    expect(
      within(nav)
        .getAllByRole("link")
        .filter((a) => a.getAttribute("aria-current") === "page")
        .map((a) => a.textContent),
    ).toEqual(["General"]);
  });

  it("with the Members and Webhooks flags on, those sections are listed in the map's order", async () => {
    vi.stubEnv("VITE_MEMBERS", "1");
    vi.stubEnv("VITE_WEBHOOKS", "1");
    open("/settings/general", account);
    const [, org] = within(await hub()).getAllByRole("list");
    if (!org) throw new Error("two lists expected");
    expect(names(org).map(([n]) => n)).toEqual([
      "General",
      "Members",
      "Approval channels",
      "API keys",
      "Webhooks",
    ]);
  });

  it("General: its own name, ID and plan; one usage read for the card and the page", async () => {
    const asked = open("/settings/general", account);
    await screen.findByRole("heading", { level: 1, name: "General" });
    const card = screen.getByRole("region", { name: "Organization" });
    expect(within(card).getByText(SESSIONS[account].org.name)).toBeTruthy();
    expect(within(card).getByText(SESSIONS[account].org.id)).toBeTruthy();
    expect(await within(card).findByText(PLAN[account])).toBeTruthy();
    const other = account === "a" ? "b" : "a";
    expect(document.body.textContent).not.toContain(SESSIONS[other].org.id);
    expect(document.body.textContent).not.toContain(SESSIONS[other].org.name);
    expect(asked.filter((k) => k === "GET /v1/usage")).toEqual(["GET /v1/usage"]);
    await waitFor(() => {
      expect(document.title).toBe("General · Settings · Levyrail");
    });
  });

  it("General: a usage read that fails claims no plan", async () => {
    open("/settings/general", account, "fails");
    const card = await screen.findByRole("region", { name: "Organization" });
    expect(await within(card).findByText("Could not load the plan.")).toBeTruthy();
    expect(within(card).queryByText(PLAN[account])).toBeNull();
  });

  it("Profile: who is signed in, under Account", async () => {
    open("/account/profile", account);
    await screen.findByRole("heading", { level: 1, name: "Profile" });
    const card = screen.getByRole("region", { name: "Your profile" });
    expect(within(card).getByText(SESSIONS[account].user.email)).toBeTruthy();
    expect(within(card).getByText(SESSIONS[account].user.display_name ?? "Not set")).toBeTruthy();
    const nav = await hub();
    expect(within(nav).getByRole("link", { name: "Profile" }).getAttribute("aria-current")).toBe(
      "page",
    );
    await waitFor(() => {
      expect(document.title).toBe("Profile · Settings · Levyrail");
    });
  });
});

describe("where the hub is drawn", () => {
  it.each(["/approvals", "/overview", "/settings/approval-channels/email"])(
    "%s has no Settings list",
    async (path) => {
      open(path, "a");
      await screen.findByRole("button", { name: "Sign out" });
      expect(screen.queryByRole("navigation", { name: "Settings" })).toBeNull();
    },
  );

  it("moving between sections keeps the same list element (nothing is drawn again)", async () => {
    open("/settings/general", "a");
    const nav = await hub();
    fireEvent.click(within(nav).getByRole("link", { name: "API keys" }));
    await screen.findByRole("heading", { level: 1, name: "API keys" });
    expect(screen.getByRole("navigation", { name: "Settings" })).toBe(nav);
  });
});

describe("Copy ID", () => {
  const session = SESSIONS.a;
  it("copies the organization's ID and says so", async () => {
    const copied: string[] = [];
    render(
      <OrganizationCard
        session={session}
        plan={{ kind: "ready", name: "free" }}
        copy={(t) => {
          copied.push(t);
          return Promise.resolve();
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy ID" }));
    expect((await screen.findByText("Copied.")).getAttribute("role")).toBe("status");
    expect(copied).toEqual([session.org.id]);
  });

  it("a clipboard that refuses, or throws, says the ID was not copied", async () => {
    for (const copy of [
      () => Promise.reject(new Error("denied")),
      () => {
        throw new Error("no clipboard");
      },
    ]) {
      render(<OrganizationCard session={session} plan={{ kind: "loading" }} copy={copy} />);
      fireEvent.click(screen.getByRole("button", { name: "Copy ID" }));
      expect(await screen.findByText("Could not copy. Select the ID.")).toBeTruthy();
      expect(screen.getByText("Loading…")).toBeTruthy();
      cleanup();
    }
  });
});

describe("tab titles (WCAG 2.4.2; C12 7996047988 S1): the section, then Settings, then the product", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it("names each section's tab after its heading, under Settings", async () => {
    vi.stubEnv("VITE_MEMBERS", "1");
    vi.stubEnv("VITE_WEBHOOKS", "1");
    const { titleOf } = await import("../src/page-title.js");
    expect(
      [
        "/account/profile",
        "/settings/general",
        "/settings/members",
        "/settings/approval-channels",
        "/settings/api-keys",
        "/settings/webhooks",
      ].map(titleOf),
    ).toEqual([
      "Profile · Settings · Levyrail",
      "General · Settings · Levyrail",
      "Members · Settings · Levyrail",
      "Approval channels · Settings · Levyrail",
      "API keys · Settings · Levyrail",
      "Webhooks · Settings · Levyrail",
    ]);
  });
  it("leaves pages outside Settings, and a section behind an off flag, as they were", async () => {
    vi.stubEnv("VITE_MEMBERS", "0");
    const { titleOf } = await import("../src/page-title.js");
    expect(titleOf("/approvals")).toBe("Approvals · Levyrail");
    expect(titleOf("/settings/members")).toBe("Page not found · Levyrail");
  });
});

describe("the phone's section row (C12 7996047988 nit)", () => {
  it("fades at its right edge, so a cut-off item reads as more to scroll", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
      "utf8",
    );
    const narrow = /\.lr-settings-nav \{\s*position: static;[^}]*\}/.exec(css)?.[0] ?? "";
    expect(narrow).toMatch(/overflow-x: auto;/);
    expect(narrow).toMatch(/mask-image: linear-gradient\(to right, #000 85%, transparent\);/);
  });
});
