import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import type { DecisionRequest } from "../src/levyrail-api.js";
import { ACTION_A1, ACTION_B1, HASH_A, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * Audit R3-3: an agent's free text may hold bidirectional overrides, isolates, zero-width marks or
 * tag characters, so the approver would read something other than what is stored and hashed. The
 * approval screen shows each one as a visible marker a screen reader names too, and says once
 * that the text holds them. Display only: what is sent back is the same hash (rule 4). Two orgs:
 * org B's clean content shows no marker and no notice.
 */
afterEach(cleanup);

const NOTICE =
  "This text holds hidden characters, shown as ⟨U+…⟩. They can change how it reads: check it before you approve.";
const RAW = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/u;

const HIDDEN = {
  summary: "Refund \u202E000 01\u202C USD",
  "note\u2066": { nested: "x\u200By" },
  label: "a\u{E0041}b",
};

function setup(org: string, content: unknown) {
  const orgs = twoOrgs();
  const i = org === ORG_A ? 0 : 1;
  Object.assign(orgs[i]?.actions[0] ?? {}, { content, draftVersion: "7" });
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  const sent: DecisionRequest[] = [];
  const api: FakeApi = {
    ...fake,
    decideApproval: (id, body) => {
      sent.push(body);
      return fake.decideApproval(id, body);
    },
  };
  return { api, sent };
}

const proposed = () => {
  const card = screen.getByRole("heading", { name: "Proposed by the agent" }).closest(".lr-card");
  if (card === null) throw new Error("no Proposed content card");
  return card;
};
const marks = () =>
  [...proposed().querySelectorAll("[aria-label^='hidden character']")].map((m) => [
    m.textContent,
    m.getAttribute("aria-label"),
  ]);

describe("R3-3: hidden characters on the approval screen", () => {
  it("org A: every hidden character is a visible, named marker, in values, keys and nested values", async () => {
    const { api } = setup(ORG_A, HIDDEN);
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText("summary");
    expect(proposed().textContent).not.toMatch(RAW);
    expect(marks()).toEqual([
      ["⟨U+202E⟩", "hidden character U+202E"],
      ["⟨U+202C⟩", "hidden character U+202C"],
      ["⟨U+2066⟩", "hidden character U+2066"],
      ["⟨U+200B⟩", "hidden character U+200B"],
      ["⟨U+E0041⟩", "hidden character U+E0041"],
    ]);
    expect(proposed().textContent).toContain("Refund ⟨U+202E⟩000 01⟨U+202C⟩ USD");
    expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  });

  it("org A: display only, the decision sends the stored hash", async () => {
    const { api, sent } = setup(ORG_A, HIDDEN);
    render(<ActionDetail api={api} id={ACTION_A1} />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve this version" }));
    await screen.findByText("Approved.");
    expect(sent).toEqual([{ decision: "approve", snapshot_hash: HASH_A }]);
  });

  it("a top-level string value is marked too", async () => {
    const { api } = setup(ORG_A, "Pay \u202Eevil\u202C");
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText(NOTICE);
    expect(proposed().textContent).not.toMatch(RAW);
    expect(marks().map(([t]) => t)).toEqual(["⟨U+202E⟩", "⟨U+202C⟩"]);
  });

  it("C7 S1 and N1: the Arabic letter mark, the invisible U+2060 to U+2064 and U+FEFF are marked", async () => {
    const { api } = setup(ORG_A, { amount: "10\u061C0 USD", word: "pay\u2060me\u2064\uFEFF" });
    render(<ActionDetail api={api} id={ACTION_A1} />);
    await screen.findByText(NOTICE);
    expect(proposed().textContent).not.toMatch(/[\u061c\u2060-\u2064\ufeff]/u);
    expect(marks().map(([t]) => t)).toEqual(["⟨U+061C⟩", "⟨U+2060⟩", "⟨U+2064⟩", "⟨U+FEFF⟩"]);
  });

  it("org B: clean content, no marker and no notice", async () => {
    const { api } = setup(ORG_B, { summary: "Refund 10 USD" });
    render(<ActionDetail api={api} id={ACTION_B1} />);
    await screen.findByText("Refund 10 USD");
    expect(marks()).toEqual([]);
    expect(screen.queryByText(NOTICE)).toBeNull();
  });
});
