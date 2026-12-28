import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * C12's approval nit 3 (8103041273): while an offer is open, "Offer ends" in the Action card
 * repeated the "Approve by" fact above it. The facts keep "Approve by" in sight; the exact
 * moment stays one press away, under Technical details, as a <time>. Two orgs.
 */
afterEach(cleanup);

const EXPIRES = "2099-01-01T00:00:00Z";

function setup(org: string) {
  const orgs = twoOrgs();
  const a = orgs[org === ORG_A ? 0 : 1]?.actions[0];
  if (!a) throw new Error("fixture");
  Object.assign(a, { content: { summary: `post of ${org}` } });
  Object.assign(a.status, { expires_at: EXPIRES });
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  return fake;
}

describe("Offer ends is not said twice in sight", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])(
    "org %s: Approve by in the facts; Offer ends only under Technical details",
    async (org, id) => {
      render(<ActionDetail api={setup(org)} id={id} />);
      await screen.findByTestId("approval-facts");
      const facts = [...document.querySelectorAll("[data-testid=approval-facts] dt")].map(
        (d) => d.textContent,
      );
      expect(facts).toContain("Approve by");
      const term = screen.getByText("Offer ends", { selector: "dt" });
      expect(term.closest("details.technical-details")).not.toBeNull();
      expect(term.nextElementSibling?.querySelector("time")?.getAttribute("datetime")).toBe(
        EXPIRES,
      );
    },
  );
});
