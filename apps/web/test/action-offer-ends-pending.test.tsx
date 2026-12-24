// Fourth first-user walk (24/12, finding 10): an action that was approved and has run still said
// "Offer ends 1 Jan 2099" on its page. Once the decision is made (or the offer has lapsed), no
// offer is left to end: the row shows only while the authorization is PENDING. Its time is a
// <time>, not raw ISO (moved here from action-times.test.tsx by rule 9 OK 8019437970). Two orgs.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const EXPIRES = "2099-01-01T00:00:00Z";
const ORGS = [
  [ORG_A, ACTION_A1, 0],
  [ORG_B, ACTION_B1, 1],
] as const;

function withAuthorization(index: number, authorization: string) {
  const orgs = twoOrgs();
  const a = orgs[index]?.actions[0];
  if (!a) throw new Error("fixture");
  Object.assign(a.status, {
    expires_at: EXPIRES,
    status: { authorization, execution: "NOT_STARTED", verification: "NOT_CHECKED" },
  });
  return orgs;
}
const dd = (term: string) =>
  screen.queryByText(term, { selector: "dt" })?.nextElementSibling ?? null;

describe.each(ORGS)("Offer ends (org %s)", (org, id, index) => {
  it("PENDING: the offer's end is shown, as a <time>, not raw ISO", async () => {
    const fake = createFakeApi(withAuthorization(index, "PENDING"));
    fake.signInAs(org);
    render(<ActionDetail api={fake} id={id} />);
    await screen.findByText("Authorization", { selector: "dt" });
    const ends = dd("Offer ends");
    expect(ends?.querySelector("time")?.getAttribute("datetime")).toBe(EXPIRES);
    expect(ends?.textContent).not.toContain(EXPIRES);
  });

  it.each(["AUTHORIZED", "REJECTED", "EXPIRED"])(
    "%s: no offer is left to end, so the row is not shown",
    async (authorization) => {
      const fake = createFakeApi(withAuthorization(index, authorization));
      fake.signInAs(org);
      render(<ActionDetail api={fake} id={id} />);
      await screen.findByText("Authorization", { selector: "dt" });
      expect(dd("Offer ends")).toBeNull();
    },
  );
});
