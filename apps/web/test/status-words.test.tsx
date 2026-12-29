// A first user reads words, not the API's enums: the words the Overview and Activity show for a
// state ("Pending", "Not checked") are the words of the Approvals State filter too, and two
// automatic words that read poorly are written out. Two tenants: each org reads its own queue.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { statusLabel } from "../src/ui/Badge.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe("statusLabel: the words a first user reads", () => {
  it.each([
    ["PENDING", "Pending"],
    ["AUTHORIZED", "Authorized"],
    ["NOT_STARTED", "Not run yet"],
    ["NOT_CHECKED", "Not checked"],
    ["QUEUED", "Queued"],
    ["NOT_APPLICABLE", "Does not apply"],
    ["UNKNOWN", "Outcome unknown"],
  ])("%s reads %s", (status, words) => {
    expect(statusLabel(status)).toBe(words);
  });
});

const OPTIONS = [
  ["", "All"],
  ["PENDING", "Pending"],
  ["AUTHORIZED", "Authorized"],
  ["DENIED", "Denied by policy"],
  ["REJECTED", "Rejected"],
  ["EXPIRED", "Expired"],
  ["CANCELLED", "Cancelled"],
  ["INVALIDATED", "Invalidated"],
];

describe("Approvals: the State filter shows words and keeps the enum as its value", () => {
  it.each([
    [ORG_A, SITE_A],
    [ORG_B, SITE_B],
  ])("org %s", async (org, site) => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ActionQueue api={fake} />);
    await screen.findByText(site, { selector: "td" });
    const filter = screen.getByLabelText(/^State/);
    const options = within(filter)
      .getAllByRole("option")
      .map((o) => [(o as HTMLOptionElement).value, o.textContent]);
    expect(options).toEqual(OPTIONS);
    expect((filter as HTMLSelectElement).value).toBe("PENDING");
    expect(within(filter).queryByText(/^[A-Z_]+$/)).toBeNull();
  });
});
