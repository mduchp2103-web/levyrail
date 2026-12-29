import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * R4-4 / F14-19, ADR-020 A6 item 2: before the owner publishes, the Public link box says that a
 * later verified undo is shown on the page, with its date only. Its own paragraph, after what
 * the link shows (R10-F12's words stay as they are). Two orgs, each on its own receipt.
 */
afterEach(cleanup);

const UNDO =
  "If this action is undone later and Levyrail verifies the undo, the page also shows the date of the undo, and nothing else about it.";

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("R4-4, the publish box, org %s", (org, id) => {
  it("says that a verified undo will show, after what the link shows", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    const setPublication = () => Promise.reject(new Error("not asked in this test"));
    render(<ReceiptPage api={{ ...fake, setPublication }} id={id} />);
    const box = await screen.findByRole("complementary", { name: "Public link" });
    const undo = [...box.querySelectorAll("p")].find((p) => p.textContent === UNDO);
    expect(undo).toBeDefined();
    const shows = box.querySelector("p.public-link-shows");
    expect(shows).not.toBeNull();
    expect(
      (shows as Element).compareDocumentPosition(undo as Element) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
