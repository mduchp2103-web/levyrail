import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * R7-C8-K1 (keyboard and screen reader pass, ops #5 8165714283): the receipt's side panel was a
 * landmark "Public link" holding a second landmark "Public link", so a screen reader named the one
 * box twice. The side panel keeps the name; the section inside keeps its heading and is no landmark.
 * Two orgs, each on its own receipt.
 */
afterEach(cleanup);

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("R7-C8-K1, org %s", (org, id) => {
  it("one landmark named Public link, with its heading", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    const setPublication = () => Promise.reject(new Error("not asked in this test"));
    render(<ReceiptPage api={{ ...fake, setPublication }} id={id} />);
    await screen.findByRole("region", { name: "Execution" });
    const named = [
      ...screen.queryAllByRole("region", { name: "Public link" }),
      ...screen.queryAllByRole("complementary", { name: "Public link" }),
    ];
    expect(named).toHaveLength(1);
    expect(named[0]?.tagName).toBe("ASIDE");
    expect(screen.getByRole("heading", { level: 2, name: "Public link" })).toBeTruthy();
  });
});
