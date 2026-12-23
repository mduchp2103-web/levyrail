// The receipt labels a connector action's target as the action page does (#1976): "Target (as
// approved)" only once the authorization is AUTHORIZED, "Target (as proposed)" before that or after
// a refusal or expiry. Two orgs, each with its own Notion page.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const ORGS = [
  [ORG_A, ACTION_A1, 0, "1b2c3d4e-0000-4000-8000-0000000000a9"],
  [ORG_B, ACTION_B1, 1, "1b2c3d4e-0000-4000-8000-0000000000b9"],
] as const;

function notionOrgs(authorization: string) {
  const orgs = twoOrgs();
  ORGS.forEach(([org, , index, page]) => {
    const a = orgs[index]?.actions[0];
    if (!a) throw new Error("fixture");
    Object.assign(a.status, {
      type: "notion.update_page",
      workflow_id: null,
      site_id: null,
      post_id: null,
      status: { ...a.status.status, authorization },
    });
    Object.assign(a, {
      content: {
        schema: "levyrail.action.v1",
        action_type: "notion.update_page",
        execution_mode: "delegated",
        org_id: org,
        client_id: org,
        agent_id: "00000000-0000-4000-8000-0000000000c1",
        payload_schema: "levyrail.notion_update_page.v1",
        payload: { page_id: page, properties: { Status: "Done" } },
        target: { host: "api.notion.com", url: `https://api.notion.com/v1/pages/${page}` },
        estimate: {
          state: "known",
          amount_micros: "0",
          currency: "USD",
          basis: "customer_estimate",
        },
        expires_at: "2026-12-24T00:00:00Z",
      },
    });
  });
  return orgs;
}
const term = (name: string) =>
  screen.queryByText(name, { selector: "dt" })?.nextElementSibling?.textContent ?? null;

describe.each(ORGS)("the receipt of a Notion action (org %s)", (org, id, _i, page) => {
  it.each([
    ["AUTHORIZED", "Target (as approved)", "Target (as proposed)"],
    ["PENDING", "Target (as proposed)", "Target (as approved)"],
    ["REJECTED", "Target (as proposed)", "Target (as approved)"],
    ["EXPIRED", "Target (as proposed)", "Target (as approved)"],
  ] as const)("when %s, the label is %s", async (authorization, shown, notShown) => {
    const fake = createFakeApi(notionOrgs(authorization));
    fake.signInAs(org);
    render(<ReceiptPage api={fake} id={id} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(term(shown)).toBe("api.notion.com");
    expect(term(notShown)).toBeNull();
    expect(term("URL")).toBe(`https://api.notion.com/v1/pages/${page}`);
  });
});
