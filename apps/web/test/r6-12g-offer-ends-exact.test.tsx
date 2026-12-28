import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { absoluteUtc } from "../src/ui/Time.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * R6-12g (C12 8145280173): the approval page's "Offer ends" said only "in 3 days" while the
 * Overview, since R10-F8 (#2713), shows the exact UTC instant beside its words. The two pages read
 * the same instant in sight now: `<Time exact>` on both. Two orgs, each with its own deadline.
 */
afterEach(cleanup);

const ORGS = [
  [ORG_A, ACTION_A1, 0, "2099-01-01T00:00:00Z"],
  [ORG_B, ACTION_B1, 1, "2098-06-15T12:30:00Z"],
] as const;

function pending(index: number, expires: string) {
  const orgs = twoOrgs();
  const a = orgs[index]?.actions[0];
  if (!a) throw new Error("fixture");
  Object.assign(a.status, {
    expires_at: expires,
    status: { authorization: "PENDING", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
  });
  return orgs;
}

describe.each(ORGS)("R6-12g, org %s: Offer ends shows its exact instant", (org, id, index, at) => {
  it("in sight, beside the words, as the Overview does", async () => {
    const fake = createFakeApi(pending(index, at));
    fake.signInAs(org);
    render(<ActionDetail api={fake} id={id} />);
    const term = await screen.findByText("Offer ends", { selector: "dt" });
    const time = term.nextElementSibling?.querySelector("time");
    expect(time?.getAttribute("datetime")).toBe(at);
    const exact = time?.querySelector(".lr-time-exact");
    // What a person reads: the words, then " · " and the instant (the break before "·" is #2757's).
    expect(exact?.textContent.trim()).toBe(`· ${absoluteUtc(at)}`);
    expect(time?.textContent.endsWith(` · ${absoluteUtc(at)}`)).toBe(true);
    expect(time?.querySelector(".lr-visually-hidden")).toBeNull();
  });
});
