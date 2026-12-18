import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Icon, type IconName } from "../src/ui/Icon.js";

afterEach(cleanup);

// The sidebar rail shows icons without labels (960–1099px), so every section needs its own mark.
const NAMES: IconName[] = [
  "overview",
  "activity",
  "agents",
  "policy",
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

const drawn = (name: IconName) => {
  const { container } = render(<Icon name={name} />);
  const svg = container.querySelector("svg");
  const marks = svg?.innerHTML ?? "";
  cleanup();
  return { svg, marks };
};

describe("Icon set: one distinct mark per sidebar section", () => {
  it("draws every name with at least one shape", () => {
    for (const name of NAMES) {
      const { svg, marks } = drawn(name);
      expect(svg?.getAttribute("aria-hidden"), name).toBe("true");
      expect(marks, name).toMatch(/<(path|rect|circle)\b/);
    }
  });

  it("no two names share a drawing", () => {
    const seen = new Map<string, IconName>();
    for (const name of NAMES) {
      const { marks } = drawn(name);
      expect(seen.get(marks), `${name} draws the same as ${seen.get(marks) ?? ""}`).toBeUndefined();
      seen.set(marks, name);
    }
  });
});
