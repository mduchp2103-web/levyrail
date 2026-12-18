import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Icon, type IconName } from "../src/ui/Icon.js";

afterEach(cleanup);

// Every sidebar entry after the shell swap (#1693, #1725) has a mark of its own: Get started,
// Policy templates and Verified rate no longer borrow overview, policy and agents.
const ALL: IconName[] = [
  "overview",
  "start",
  "activity",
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

const marks = (name: IconName) => {
  const { container } = render(<Icon name={name} />);
  const html = container.querySelector("svg")?.innerHTML ?? "";
  cleanup();
  return html;
};

describe("Icon: marks for every sidebar entry", () => {
  it("start, template and verified draw something", () => {
    for (const name of ["start", "template", "verified"] as IconName[]) {
      expect(marks(name), name).toMatch(/<(path|rect|circle)\b/);
    }
  });

  it("no two names share a drawing", () => {
    const seen = new Map<string, IconName>();
    for (const name of ALL) {
      const m = marks(name);
      expect(seen.get(m), `${name} draws the same as ${seen.get(m) ?? ""}`).toBeUndefined();
      seen.set(m, name);
    }
  });
});
