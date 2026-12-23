// First-run faults seen in a real run: plain words on the action and receipt pages.
// - The action page says "Approved. Waiting for the agent to run it." for an action that is
//   AUTHORIZED and NOT_STARTED, and for no other state: two badges alone read as a failed check.
// - The receipt of a connector action (here `notion.update_page`) shows the target its approved
//   snapshot names, not "not reported"; the WordPress row stays as merged.
// Two tenants throughout (hard rule 16): org A and org B, each with its own action.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const SENTENCE = "Approved. Waiting for the agent to run it.";
type Axes = ActionStatus["status"];

const passing = {
  result_id: "00000000-0000-4000-8000-0000000000e1",
  check: "rest_readback" as const,
  result: "pass" as const,
  checked_at: "2026-12-01T00:00:01Z",
  evidence: {
    fetched_at: "2026-12-01T00:00:00Z",
    post_id: "42",
    status: "publish",
    modified_gmt: null,
    content_hash: null,
    expected_content_hash: null,
    checks: null,
    link: null,
    error: null,
  },
};

const ORGS = [
  [ORG_A, ACTION_A1, 0],
  [ORG_B, ACTION_B1, 1],
] as const;

/** The action page of one org's action, with the given three states on both answers. */
async function actionPage(org: string, id: string, index: number, axes: Axes) {
  const orgs = twoOrgs();
  const a = orgs[index]?.actions[0];
  if (!a) throw new Error("fixture");
  Object.assign(a.status, { status: axes });
  if (axes.verification === "VERIFIED") Object.assign(a, { results: [passing] });
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  render(<ActionDetail api={fake} id={id} />);
  await screen.findByText("Authorization", { selector: "dt" });
}

describe.each(ORGS)("action page, org %s", (org, id, index) => {
  it("an approved action that has not started says so in one plain sentence", async () => {
    await actionPage(org, id, index, {
      authorization: "AUTHORIZED",
      execution: "NOT_STARTED",
      verification: "NOT_CHECKED",
    });
    const line = screen.getByText(SENTENCE);
    expect(line.tagName).toBe("P");
    expect(line.getAttribute("role")).not.toBe("alert");
    expect(screen.queryAllByText(SENTENCE)).toHaveLength(1);
  });

  it.each<[string, Axes]>([
    [
      "pending approval",
      { authorization: "PENDING", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
    ],
    ["denied", { authorization: "DENIED", execution: "NOT_STARTED", verification: "NOT_CHECKED" }],
    [
      "rejected",
      { authorization: "REJECTED", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
    ],
    [
      "expired",
      { authorization: "EXPIRED", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
    ],
    [
      "cancelled",
      { authorization: "CANCELLED", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
    ],
    [
      "invalidated",
      { authorization: "INVALIDATED", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
    ],
    ["queued", { authorization: "AUTHORIZED", execution: "QUEUED", verification: "NOT_CHECKED" }],
    [
      "executing",
      { authorization: "AUTHORIZED", execution: "DISPATCHING", verification: "NOT_CHECKED" },
    ],
    [
      "succeeded",
      { authorization: "AUTHORIZED", execution: "SUCCEEDED", verification: "NOT_CHECKED" },
    ],
    ["failed", { authorization: "AUTHORIZED", execution: "FAILED", verification: "NOT_CHECKED" }],
    ["unknown", { authorization: "AUTHORIZED", execution: "UNKNOWN", verification: "UNKNOWN" }],
    ["verified", { authorization: "AUTHORIZED", execution: "SUCCEEDED", verification: "VERIFIED" }],
    [
      "verification failed",
      { authorization: "AUTHORIZED", execution: "SUCCEEDED", verification: "FAILED" },
    ],
  ])("%s: no such sentence", async (_name, axes) => {
    await actionPage(org, id, index, axes);
    expect(screen.queryByText(SENTENCE)).toBeNull();
  });
});

const PAGES = [
  "1b2c3d4e-0000-4000-8000-0000000000a9",
  "1b2c3d4e-0000-4000-8000-0000000000b9",
] as const;

/** The approved snapshot of a `notion.update_page` action, as the API stores it. */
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

/** Both orgs' first action turned into a Notion action with its own page; content may be given. */
function notionOrgs(content: (org: string, page: string) => unknown = notionContent) {
  const orgs = twoOrgs();
  ORGS.forEach(([org, , index]) => {
    const a = orgs[index]?.actions[0];
    if (!a) throw new Error("fixture");
    Object.assign(a.status, {
      type: "notion.update_page",
      workflow_id: null,
      site_id: null,
      post_id: null,
    });
    Object.assign(a, { content: content(org, PAGES[index]) });
  });
  return orgs;
}

async function receiptOf(orgs: ReturnType<typeof twoOrgs>, org: string, id: string) {
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  render(<ReceiptPage api={fake} id={id} />);
  await screen.findByRole("region", { name: "Execution" });
}
const term = (name: string) =>
  screen.queryByText(name, { selector: "dt" })?.nextElementSibling?.textContent ?? null;

describe.each(ORGS)("receipt, org %s", (org, id, index) => {
  const page = PAGES[index];
  const otherPage = PAGES[1 - index] ?? "";

  it("a Notion receipt shows the target its approved snapshot names, not 'not reported'", async () => {
    await receiptOf(notionOrgs(), org, id);
    expect(term("Target")).toBe("api.notion.com");
    expect(term("URL")).toBe(`https://api.notion.com/v1/pages/${page}`);
    expect(term("Site")).toBeNull();
    expect(document.body.textContent).not.toContain(otherPage);
    // As text, never a link.
    expect(document.querySelector("a[href^='https://api.notion.com']")).toBeNull();
  });

  it.each<[string, (o: string, p: string) => unknown]>([
    ["erased content", () => null],
    ["a snapshot without a target", (o, p) => ({ ...notionContent(o, p), target: null })],
    [
      "a target that is not two strings",
      (o, p) => ({ ...notionContent(o, p), target: { host: 1, url: null } }),
    ],
    ["another snapshot schema", (o, p) => ({ ...notionContent(o, p), schema: "other.v1" })],
  ])("%s: still 'not reported', nothing invented", async (_name, content) => {
    await receiptOf(notionOrgs(content), org, id);
    expect(term("Target")).toBe("not reported");
    expect(term("URL")).toBeNull();
  });

  it("a target the receipt names itself is shown as it is, not the snapshot's", async () => {
    const orgs = notionOrgs();
    Object.assign(orgs[index]?.actions[0] ?? {}, {
      target: { host: "api.example.com", url: "https://api.example.com/v1/x" },
    });
    await receiptOf(orgs, org, id);
    expect(term("Target")).toBe("api.example.com");
    expect(term("URL")).toBe("https://api.example.com/v1/x");
  });

  it("a WordPress receipt keeps its one Target row", async () => {
    await receiptOf(twoOrgs(), org, id);
    const site = index === 0 ? SITE_A : SITE_B;
    expect(term("Target")).toBe(`site ${site}, post 42, draft version 1`);
    expect(term("URL")).toBeNull();
  });
});
