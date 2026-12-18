// Approvals gets a mark of its own: with the Activity page on, Activity and Approvals sat side by
// side with the same "activity" mark (C12 on #1778).
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Icon, type IconName } from "../src/ui/Icon.js";

afterEach(cleanup);

const marks = (name: IconName) => {
  const { container } = render(<Icon name={name} />);
  const html = container.querySelector("svg")?.innerHTML ?? "";
  cleanup();
  return html;
};

const ALL: IconName[] = [
  "overview",
  "start",
  "activity",
  "approvals",
  "agents",
  "policy",
  "template",
  "verified",
  "budget",
  "wallet",
  "connections",
  "notifications",
  "clients",
  "reports",
  "keys",
  "settings",
  "power",
];

describe("Icon: approvals", () => {
  it("draws an inbox (a tray line and its box)", () => {
    const m = marks("approvals");
    expect(m).toMatch(/<polyline\b/);
    expect(m).toMatch(/<path\b/);
  });

  it("is not the activity mark, and no two names share a drawing", () => {
    expect(marks("approvals")).not.toBe(marks("activity"));
    const seen = new Map<string, IconName>();
    for (const name of ALL) {
      const m = marks(name);
      expect(seen.get(m), `${name} draws the same as ${seen.get(m) ?? ""}`).toBeUndefined();
      seen.set(m, name);
    }
  });
});
