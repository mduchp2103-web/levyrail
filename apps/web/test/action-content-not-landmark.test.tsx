import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

// Walk 21: each proposed content field was a <pre role="region">, so a screen reader's landmark
// list held regions named "title" and "content", one per content key. A field is now a named,
// focusable group: still reachable by Tab to scroll, no longer a landmark.
function withContent(index: number, content: unknown) {
  const orgs = twoOrgs();
  const a = orgs[index]?.actions[0];
  if (!a) throw new Error("fixture");
  Object.assign(a, { content });
  return orgs;
}

async function show(org: string, id: string, index: number, content: unknown) {
  const fake = createFakeApi(withContent(index, content));
  fake.signInAs(org);
  render(<ActionDetail api={fake} id={id} />);
  await screen.findByText("Authorization", { selector: "dt" });
}

describe.each([
  [ORG_A, ACTION_A1, 0],
  [ORG_B, ACTION_B1, 1],
])("action page content (org %s)", (org, id, index) => {
  it("keyed content: each field is a named, focusable group, not a landmark", async () => {
    await show(org, id, index, { title: "Hello", content: "<p>Body</p>" });
    for (const name of ["title", "content"]) {
      expect(screen.queryByRole("region", { name })).toBeNull();
      expect(screen.getByRole("group", { name }).getAttribute("tabindex")).toBe("0");
    }
  });

  it("one value: a named, focusable group, not a landmark", async () => {
    await show(org, id, index, "plain text");
    expect(screen.queryByRole("region", { name: "Proposed content" })).toBeNull();
    expect(screen.getByRole("group", { name: "Proposed content" })).toBeTruthy();
  });
});
