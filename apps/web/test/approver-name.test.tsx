import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, HASH_A, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** An approved action whose approver has no display name on record (V1: `display_name: string | null`). */
async function approvedWithoutName(): Promise<FakeApi> {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(ORG_A);
  await fake.decideApproval(ACTION_A1, { decision: "approve", snapshot_hash: HASH_A });
  return {
    ...fake,
    getActionReceipt: async (id) => {
      const r = await fake.getActionReceipt(id);
      const approval = r.authorization.approval;
      if (approval === null) throw new Error("the fake must have recorded the approval");
      return {
        ...r,
        authorization: {
          ...r.authorization,
          approval: { ...approval, approver: { ...approval.approver, display_name: null } },
        },
      };
    },
  };
}
const NO_NAME = "an approver whose name is not on record";

describe("an approver without a display name (api-spec §4.9)", () => {
  it("the receipt says the name is not on record, not 'by null' or 'by  at'", async () => {
    render(<ReceiptPage api={await approvedWithoutName()} id={ACTION_A1} />);
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).toContain(`approve by ${NO_NAME} at `);
    expect(document.body.textContent).not.toMatch(/by null|by {2}at/);
  });

  it("the action page says so too", async () => {
    render(<ActionDetail api={await approvedWithoutName()} id={ACTION_A1} />);
    const decision = (await screen.findByText("Decision", { selector: "dt" })).nextElementSibling;
    expect(decision?.textContent).toMatch(new RegExp(`^approve by ${NO_NAME} at `));
  });
});
