// F14-16 (ADR-020 A6 item 5, decided 29/12, ops #6 8178195422 item 5): an undo is never authorized
// by a policy ALLOW (§2.4; a trigger refuses one stored with ALLOW). Until `ReceiptV1` carries
// `undoes`, the action page reads it from the action's status: where an AUTHORIZED, NOT_STARTED
// action without an approval record would say "Allowed by the policy", an undo says instead that
// an undo always needs a person's approval. Any other action keeps its sentence. Two tenants.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const ALLOWED = "Allowed by the policy. Waiting for the agent to run it.";
const UNDO_NO_APPROVAL =
  "An undo always needs a person's approval, and none is recorded for this one. It should not run.";
const UNDONE_ORIGINAL = "00000000-0000-4000-8000-00000000cafe";

const APPROVED = "Approved. Waiting for the agent to run it.";

async function page(
  index: 0 | 1,
  org: string,
  id: string,
  undoes: string | null,
  approvedByPerson = false,
) {
  const orgs = twoOrgs();
  const a = orgs[index]?.actions[0];
  if (!a) throw new Error("fixture");
  Object.assign(a.status, {
    status: { authorization: "AUTHORIZED", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
    expires_at: "2099-01-01T00:00:00Z",
    undoes,
  });
  if (approvedByPerson)
    a.approval = {
      action_id: id,
      decision: "approve",
      snapshot_hash: a.status.snapshot_hash,
      approver: { user_id: orgs[index]?.session.user.id ?? "", display_name: "Reviewer" },
      decided_at: "2026-12-01T00:00:00Z",
    };
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  render(<ActionDetail api={fake} id={id} />);
  await screen.findByRole("heading", { level: 1 });
}

describe.each([
  [0, ORG_A, ACTION_A1],
  [1, ORG_B, ACTION_B1],
] as const)("F14-16, org %#", (index, org, id) => {
  it("an undo with no approval record never reads as allowed by the policy", async () => {
    await page(index, org, id, UNDONE_ORIGINAL);
    expect(await screen.findByText(UNDO_NO_APPROVAL)).toBeTruthy();
    expect(screen.queryByText(ALLOWED)).toBeNull();
    expect(screen.queryByText(/Allowed by the policy/)).toBeNull();
  });
  it("an undo a person approved keeps the approved sentence", async () => {
    await page(index, org, id, UNDONE_ORIGINAL, true);
    expect(await screen.findByText(APPROVED)).toBeTruthy();
    expect(screen.queryByText(UNDO_NO_APPROVAL)).toBeNull();
  });
  it("an action that undoes nothing keeps its sentence", async () => {
    await page(index, org, id, null);
    expect(await screen.findByText(ALLOWED)).toBeTruthy();
    expect(screen.queryByText(UNDO_NO_APPROVAL)).toBeNull();
  });
});
