import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { ApiProblem } from "../src/api.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * Round 6, R6-12b (C12, ops #2 8134095469): after a decision, the page reads the action again.
 * When that read failed too (a 429, or offline), only "Could not load the action." was left:
 * the notice that said whether the decision counted was dropped with the page. It now stays,
 * above the error, so the person still knows. Two orgs.
 */
afterEach(cleanup);

function setup(org: string, decideError: Error) {
  const orgs = twoOrgs();
  Object.assign(orgs[org === ORG_A ? 0 : 1]?.actions[0] ?? {}, {
    content: { summary: `the post of ${org}` },
  });
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  let decided = false;
  const api = {
    ...fake,
    decideApproval: () => {
      decided = true;
      return Promise.reject(decideError);
    },
    getAction: (x: string) =>
      decided
        ? Promise.reject(new ApiProblem({ status: 429, code: "rate_limited" }))
        : fake.getAction(x),
  };
  return api;
}

describe("R6-12b: the decision's notice survives a failed re-read", () => {
  it.each([
    [
      ORG_A,
      ACTION_A1,
      new ApiProblem({ status: 429, code: "rate_limited" }),
      "Your decision was refused (rate_limited) and was not recorded.",
    ],
    [
      ORG_B,
      ACTION_B1,
      new ApiProblem({ status: 429, code: "rate_limited" }),
      "Your decision was refused (rate_limited) and was not recorded.",
    ],
    [ORG_A, ACTION_A1, new TypeError("Failed to fetch"), "Your decision could not be confirmed."],
    [ORG_B, ACTION_B1, new TypeError("Failed to fetch"), "Your decision could not be confirmed."],
  ])("org %s: the notice stays above the error", async (org, id, err, words) => {
    render(<ActionDetail api={setup(org, err)} id={id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve this version" }));
    await screen.findByText(/Could not load the action\./);
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain(words);
    // Above the error, in reading order.
    const error = screen.getByRole("alert");
    expect(notice.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
