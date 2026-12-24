// Second first-user walk (23/12, judgement call 1; C12 8011763923): an action whose outcome is
// UNKNOWN needs a person (hard rule 5), and Activity had no view for it. A "Needs review" view
// next to Waiting asks the list route for execution UNKNOWN, keeps its place in the address
// (`?view=review`), and says so when there is none. Two orgs, the fake API.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_PATH, Activity } from "../src/Activity.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

function openAt(org: string, address: string) {
  vi.stubEnv("VITE_ACTIVITY", "1");
  window.history.replaceState(null, "", address);
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  const list = vi.spyOn(fake, "listActions");
  render(<Activity api={fake} />);
  return list;
}

describe.each([ORG_A, ORG_B])("org %s", (org) => {
  it("the Needs review tab, right after Waiting, asks for execution UNKNOWN", async () => {
    const list = openAt(org, ACTIVITY_PATH);
    const tabs = (await screen.findAllByRole("tab")).map((t) => t.textContent);
    expect(tabs.indexOf("Needs review")).toBe(tabs.indexOf("Waiting") + 1);
    fireEvent.click(screen.getByRole("tab", { name: "Needs review" }));
    await waitFor(() => {
      expect(list.mock.calls.at(-1)?.[0]).toEqual({ execution_status: "UNKNOWN", limit: 25 });
    });
    expect(new URLSearchParams(window.location.search).get("view")).toBe("review");
  });

  it("opens on it from the address", async () => {
    const list = openAt(org, `${ACTIVITY_PATH}?view=review`);
    await waitFor(() => {
      expect(list.mock.calls.at(-1)?.[0]).toEqual({ execution_status: "UNKNOWN", limit: 25 });
    });
    expect(screen.getByRole("tab", { name: "Needs review" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("with a type that finds none, names the view", async () => {
    openAt(org, `${ACTIVITY_PATH}?view=review&type=nothing.here`);
    await screen.findByText("No nothing.here actions that need review.");
  });

  it("names its table in a sentence, and the other views keep theirs", async () => {
    openAt(org, `${ACTIVITY_PATH}?view=review`);
    expect(await screen.findByRole("table", { name: "Actions that need review" })).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Needs review actions" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Verified" }));
    expect(await screen.findByRole("table", { name: "Verified actions" })).toBeTruthy();
  });
});

// At 375px five tabs are wider than the column (C12 S1 on #2030): the tabs are a grid item of
// `.activity`, and a grid item's `min-width: auto` let the tab row widen the page (382px). With
// `min-width: 0` the row scrolls inside itself; its edge shadows say more tabs are off to the side,
// over covers in the page colour that sits behind the tabs. jsdom lays nothing out: the rules are
// checked here, the page width in Chromium at 375 (in the PR).
describe("the Activity tabs on a narrow screen", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
    "utf8",
  ).replace(/\/\*[^]*?\*\//g, "");
  const rule = (selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [...css.matchAll(new RegExp(`(?:^|\\n|,)\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))]
      .map((m) => m[1] ?? "")
      .join("\n");
  };

  it("lets the tab row shrink to the column instead of widening the page", () => {
    expect(rule(".activity > .lr-tabs")).toMatch(/min-width:\s*0/);
  });

  it("shows an edge shadow over covers in the page colour while the row scrolls", () => {
    const bg = rule(".activity .lr-tabs-list");
    expect(bg.match(/var\(--lr-color-bg\) 30%, transparent\)[^,]*local/g)).toHaveLength(2);
    expect(bg.match(/rgb\(17 17 17 \/ 0\.16\), transparent\)[^,]*scroll/g)).toHaveLength(2);
  });
});
