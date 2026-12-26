// First run (ops 7998105041 point 6, follow-up of #1959): the action page of a connector action
// (here `notion.update_page`) shows the target its approved snapshot names, as the receipt does,
// labelled "Target (as approved)", instead of "Target: not reported". A WordPress action keeps
// its rows; a snapshot that names no target still reads "not reported".
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const ORGS = [
  [ORG_A, ACTION_A1, 0, "1b2c3d4e-0000-4000-8000-0000000000a9"],
  [ORG_B, ACTION_B1, 1, "1b2c3d4e-0000-4000-8000-0000000000b9"],
] as const;

function notionContent(org: string, page: string) {
  return {
    schema: "levyrail.action.v1",
    action_type: "notion.update_page",
    execution_mode: "delegated",
    org_id: org,
    client_id: org,
    agent_id: "00000000-0000-4000-8000-0000000000c1",
    payload_schema: "levyrail.notion_update_page.v1",
    payload: { page_id: page, properties: { Status: "Done" } },
    target: { host: "api.notion.com", url: `https://api.notion.com/v1/pages/${page}` },
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-24T00:00:00Z",
  };
}

/** Both orgs' first action as a Notion action with its own page; content may be given. */
function notionOrgs(content: (org: string, page: string) => unknown = notionContent) {
  const orgs = twoOrgs();
  ORGS.forEach(([org, , index, page]) => {
    const a = orgs[index]?.actions[0];
    if (!a) throw new Error("fixture");
    Object.assign(a.status, {
      type: "notion.update_page",
      workflow_id: null,
      site_id: null,
      post_id: null,
    });
    Object.assign(a, { content: content(org, page) });
  });
  return orgs;
}

async function actionPage(orgs: ReturnType<typeof twoOrgs>, org: string, id: string) {
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  render(<ActionDetail api={fake} id={id} />);
  await screen.findByText("Authorization", { selector: "dt" });
}
const term = (name: string) =>
  screen.queryByText(name, { selector: "dt" })?.nextElementSibling?.textContent ?? null;

describe.each(ORGS)("the action page of a Notion action (org %s)", (org, id, _i, page) => {
  it.each([
    ["AUTHORIZED", "Target (as approved)", "Target (as proposed)"],
    ["REJECTED", "Target (as proposed)", "Target (as approved)"],
    ["EXPIRED", "Target (as proposed)", "Target (as approved)"],
  ] as const)("when %s, the label is %s", async (authorization, shown, notShown) => {
    const orgs = notionOrgs();
    orgs.forEach((o) => {
      const a = o.actions[0];
      if (a) Object.assign(a.status, { status: { ...a.status.status, authorization } });
    });
    await actionPage(orgs, org, id);
    expect(term(shown)).toBe("api.notion.com");
    expect(term(notShown)).toBeNull();
  });

  it("while pending, shows the target as proposed: its host and URL, as text", async () => {
    await actionPage(notionOrgs(), org, id);
    expect(term("Target (as proposed)")).toBe("api.notion.com");
    expect(term("Target (as approved)")).toBeNull();
    expect(term("URL")).toBe(`https://api.notion.com/v1/pages/${page}`);
    expect(term("Target")).toBeNull();
    expect(document.querySelector("a[href^='https://api.notion.com']")).toBeNull();
    const other = ORGS.find(([o]) => o !== org)?.[3] ?? "";
    expect(document.body.textContent).not.toContain(other);
  });

  it.each([
    ["erased content", () => null],
    [
      "a snapshot without a target",
      (o: string, p: string) => ({ ...notionContent(o, p), target: null }),
    ],
    [
      "another snapshot schema",
      (o: string, p: string) => ({ ...notionContent(o, p), schema: "other.v1" }),
    ],
  ])("%s: the target still reads not reported", async (_case, content) => {
    await actionPage(notionOrgs(content), org, id);
    expect(term("Target")).toBe("not reported");
    expect(term("Target (as approved)")).toBeNull();
    expect(term("URL")).toBeNull();
  });
});

describe.each(ORGS)("the action page of a WordPress action (org %s)", (org, id) => {
  it("keeps its site, post and draft rows, with no 'as approved' row", async () => {
    await actionPage(twoOrgs(), org, id);
    expect(term("Site id")).not.toBeNull();
    expect(term("Target (as approved)")).toBeNull();
  });
});
