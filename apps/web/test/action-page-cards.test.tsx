import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** The action page in two cards, as the receipt page is (C12 8054523014). */
describe("the action page in cards", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("workspace %s: the facts and the content each in a titled card", async (org, id) => {
    const orgs = twoOrgs();
    for (const o of orgs) Object.assign(o.actions[0] ?? {}, { content: { title: "Hello" } });
    const api = createFakeApi(orgs);
    api.signInAs(org);
    render(<ActionDetail api={api} id={id} />);
    const approve = await screen.findByRole("button", { name: "Approve this version" });

    const card = (title: string) => {
      const h = screen.getByRole("heading", { level: 2, name: title });
      const c = h.closest(".lr-card");
      expect(c).not.toBeNull();
      return c as HTMLElement;
    };
    const facts = card("Action");
    const content = card("Proposed by the agent");
    expect(facts).not.toBe(content);

    expect(facts.querySelector("dl")).not.toBeNull();
    expect(facts.textContent).toContain("Snapshot hash");
    expect(content.querySelector("pre")).not.toBeNull();
    expect(content.textContent).not.toContain("Snapshot hash");

    // The decision stays outside both cards.
    expect(approve.closest(".lr-card")).toBeNull();
    expect(screen.getByRole("button", { name: "Reject" }).closest(".lr-card")).toBeNull();

    // A card is not a landmark: the content must not become one (walk 21).
    expect(screen.queryByRole("region", { name: "Action" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Proposed content" })).toBeNull();
  });
});
