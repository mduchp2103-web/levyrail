// R6-12h, the top bar (C12's decision, ops #6 8171394665): "Running" is a claim about now, so
// while the browser is offline a running workspace's state word reads "Offline", its dot neutral.
// A paused workspace keeps "Paused": the last known and safer state. The button stays enabled
// with its name. Two workspaces.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { usePauseAll } from "../src/PauseAll.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function offline(on: boolean) {
  vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(!on);
  act(() => {
    window.dispatchEvent(new Event(on ? "offline" : "online"));
  });
}

function setup(orgId: string, paused: boolean) {
  const fake = createFakeAccountApi([
    {
      orgId: ORG_A,
      user: { id: USER_A, display_name: "Anna" },
      keys: [],
      dailyLimit: 100,
      usedToday: 0,
    },
    {
      orgId: ORG_B,
      user: { id: USER_B, display_name: "Ben" },
      keys: [],
      dailyLimit: 100,
      usedToday: 0,
    },
  ]);
  fake.signInAs(orgId);
  if (paused) void fake.setKillSwitch({ scope: "org", state: "on", reason: "incident 42" });
  return fake;
}

function Bar({ api, who }: { api: ReturnType<typeof createFakeAccountApi>; who: string }) {
  const { button } = usePauseAll(api, "/overview", who);
  return <header>{button}</header>;
}

const state = (b: HTMLElement) => b.querySelector(".lr-topbar-state")?.textContent;

describe.each([
  { org: ORG_A, who: USER_A },
  { org: ORG_B, who: USER_B },
])("the top bar of $org", ({ org, who }) => {
  it("running, then offline: the word is Offline; back online: Running", async () => {
    offline(false);
    render(<Bar api={setup(org, false)} who={who} />);
    const button = await screen.findByRole("button", { name: "Pause all agents" });
    expect(state(button)).toBe("Running");
    offline(true);
    expect(state(button)).toBe("Offline");
    expect(button.hasAttribute("data-offline")).toBe(true);
    expect((button as HTMLButtonElement).disabled).toBe(false);
    offline(false);
    expect(state(button)).toBe("Running");
    expect(button.hasAttribute("data-offline")).toBe(false);
  });

  it("paused, then offline: it keeps Paused", async () => {
    offline(false);
    render(<Bar api={setup(org, true)} who={who} />);
    const button = await screen.findByRole("button", { name: "Resume agents" });
    offline(true);
    expect(state(button)).toBe("Paused");
    expect(button.hasAttribute("data-offline")).toBe(false);
  });
});

describe("the look", () => {
  it("an offline state's dot takes the neutral colour", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "v3-shell.css"), "utf8");
    const rule = /\.lr-btn\.lr-topbar-kill\[data-offline\] \.lr-topbar-state-dot \{([^}]*)\}/.exec(
      css,
    );
    expect(rule?.[1] ?? "").toMatch(/background:\s*var\(--lr-color-neutral\)/);
  });
});
