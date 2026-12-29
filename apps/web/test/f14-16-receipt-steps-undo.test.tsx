// F14-16 (ADR-020 A6 item 5), the receipt's steps (C7 8179168258 Q2): an undo is never authorized
// by a policy ALLOW (§2.4), so the Approval step of an AUTHORIZED undo with no approval record never
// reads "Allowed by policy". `ReceiptV1` has no `undoes` yet, so the page reads it from the action's
// status (A6 item 5); a status that fails or does not answer in 2 s Two tenants.
// gives a step that claims neither (C7 8180376456 Q2).
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const UNDO_STEP = "An undo needs a person's approval; none is recorded";
// C7 8180376456 Q2: when the status cannot say, the step claims neither (true of both kinds).
const UNKNOWN_STEP = "Authorized; no approval record";
const ORIGINAL = "00000000-0000-4000-8000-00000000cafe";

async function page(
  index: 0 | 1,
  org: string,
  id: string,
  undoes: string | null,
  status: "ok" | "fails" | "hangs" = "ok",
  approvedByPerson = false,
) {
  const orgs = twoOrgs();
  const a = orgs[index]?.actions[0];
  if (!a) throw new Error("fixture");
  Object.assign(a.status, {
    status: { authorization: "AUTHORIZED", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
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
  const api =
    status === "fails"
      ? { ...fake, getAction: () => Promise.reject(new Error("status down")) }
      : status === "hangs"
        ? { ...fake, getAction: () => new Promise<never>(() => undefined) }
        : fake;
  render(<ReceiptPage api={api} id={id} />);
  await screen.findByText("Approval", {}, { timeout: 4000 });
}

describe.each([
  [0, ORG_A, ACTION_A1],
  [1, ORG_B, ACTION_B1],
] as const)("F14-16, the receipt's steps, org %#", (index, org, id) => {
  it("an undo with no approval record: the Approval step says it needs a person", async () => {
    await page(index, org, id, ORIGINAL);
    expect(await screen.findByText(UNDO_STEP)).toBeTruthy();
    expect(screen.queryByText("Allowed by policy")).toBeNull();
  });
  it('an action that undoes nothing keeps "Allowed by policy"', async () => {
    await page(index, org, id, null);
    expect(await screen.findByText("Allowed by policy")).toBeTruthy();
    expect(screen.queryByText(UNDO_STEP)).toBeNull();
  });
  it("an undo a person approved keeps its approver", async () => {
    await page(index, org, id, ORIGINAL, "ok", true);
    expect(await screen.findByText("By Reviewer")).toBeTruthy();
    expect(screen.queryByText(UNDO_STEP)).toBeNull();
  });
  it("a status that fails to load: the step claims neither ALLOW nor undo", async () => {
    await page(index, org, id, ORIGINAL, "fails");
    expect(await screen.findByText(UNKNOWN_STEP)).toBeTruthy();
    expect(screen.queryByText("Allowed by policy")).toBeNull();
  });
  it("a status that never answers still lets the receipt show, claiming neither", async () => {
    await page(index, org, id, ORIGINAL, "hangs");
    expect(await screen.findByText(UNKNOWN_STEP)).toBeTruthy();
    expect(screen.queryByText("Allowed by policy")).toBeNull();
  }, 8000);
});
