// Connectors gets a mark of its own (C2's ask for the connectors page): two linked ends, not the
// plug that Webhooks already uses in the same sidebar section.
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
  "connectors",
  "notifications",
  "clients",
  "reports",
  "keys",
  "settings",
  "power",
];

describe("Icon: connectors", () => {
  it("draws two linked ends (two paths)", () => {
    expect(marks("connectors").match(/<path\b/g)).toHaveLength(2);
  });

  it("is not the plug of Webhooks, and no two names share a drawing", () => {
    expect(marks("connectors")).not.toBe(marks("connections"));
    const seen = new Map<string, IconName>();
    for (const name of ALL) {
      const m = marks(name);
      expect(seen.get(m), `${name} draws the same as ${seen.get(m) ?? ""}`).toBeUndefined();
      seen.set(m, name);
    }
  });
});
