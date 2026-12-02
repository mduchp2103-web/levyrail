import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { ApiProblem } from "../src/api.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { ACTION_A1, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** The page sends a decision and the API (or something in front of it) answers with `failure`. */
async function decideWith(failure: ApiProblem, button: "Approve this version" | "Reject") {
  const orgs = twoOrgs();
  Object.assign(orgs[0]?.actions[0] ?? {}, { content: { title: "Hello" } });
  const fake = createFakeApi(orgs);
  fake.signInAs(ORG_A);
  let sent = 0;
  const api: FakeApi = {
    ...fake,
    decideApproval: () => {
      sent += 1;
      return Promise.reject(failure);
    },
  };
  render(<ActionDetail api={api} id={ACTION_A1} />);
  fireEvent.click(await screen.findByRole("button", { name: button }));
  const notice = await screen.findByText(/^Your decision/);
  return { text: notice.textContent, sent };
}
const UNCONFIRMED =
  "Your decision could not be confirmed. The current state of the action is shown below.";

describe("a decision whose answer is not the API's own refusal (hard rule 5)", () => {
  it.each([
    ["a 4xx page of a proxy (no problem code)", 403, "unknown"],
    ["a 4xx page the client cannot read", 400, "invalid_response"],
    ["a 408 from a gateway in front of the API", 408, "unknown"],
    ["a 502", 502, "unknown"],
    ["a 503", 503, "service_unavailable"],
  ])("%s does not say the decision was not recorded", async (_, status, code) => {
    const { text, sent } = await decideWith(
      new ApiProblem({ status, code }),
      "Approve this version",
    );
    expect(text).toBe(UNCONFIRMED);
    expect(text).not.toMatch(/not recorded|refused/);
    expect(sent).toBe(1); // and nothing was sent again
  });

  it("a refusal with a code of the API's own still says it was refused and not recorded", async () => {
    const { text } = await decideWith(
      new ApiProblem({ status: 403, code: "forbidden_scope" }),
      "Reject",
    );
    expect(text).toBe("Your decision was refused (forbidden_scope) and was not recorded.");
  });
});
