// Walk 4, finding 1: the action page and the receipt show Authorization and Execution in the
// list's words ("Pending", "Not run yet"), not the API's (PENDING, NOT_STARTED). Verification keeps
// its own label. Under C12's choice (a), 8020613608, the API word is in the download and the API
// only. Two tenants, both pages.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi, type FakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

type Execution = "UNKNOWN" | undefined;

function signedIn(org: string, execution: Execution): FakeApi {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  if (execution === undefined) return fake;
  return {
    ...fake,
    getAction: async (id) => {
      const s = await fake.getAction(id);
      return { ...s, status: { ...s.status, execution } };
    },
    getActionReceipt: async (id) => {
      const r = await fake.getActionReceipt(id);
      return { ...r, execution: { ...r.execution, status: execution } };
    },
  };
}

/** The Authorization and Execution badges' words on the action page. */
async function actionPage(org: string, id: string, execution?: Execution) {
  render(<ActionDetail api={signedIn(org, execution)} id={id} />);
  await screen.findByText("Authorization", { selector: "dt" });
  return ["Authorization", "Execution"].map(
    (name) =>
      screen.getByText(name, { selector: "dt" }).nextElementSibling?.querySelector(".lr-badge")
        ?.textContent,
  );
}

/** The same two badges on the receipt. */
async function receipt(org: string, id: string, execution?: Execution) {
  render(<ReceiptPage api={signedIn(org, execution)} id={id} />);
  await screen.findByRole("region", { name: "Execution" });
  return ["Authorization", "Execution"].map(
    (name) => screen.getByRole("region", { name }).querySelector("h2 + p > .lr-badge")?.textContent,
  );
}

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("org %s", (org, id) => {
  it.each([
    ["action page", actionPage],
    ["receipt", receipt],
  ])("%s: authorization and execution in the list's words, no API word", async (_, page) => {
    const words = await page(org, id);
    expect(words).toEqual(["Pending", "Not run yet"]);
    for (const w of words) expect(w).not.toMatch(/[A-Z_]{4,}/);
  });

  it.each([
    ["action page", actionPage],
    ["receipt", receipt],
  ])(
    "%s: an UNKNOWN execution reads Unknown, never as not run or failed (rule 5)",
    async (_, page) => {
      const [, execution] = await page(org, id, "UNKNOWN");
      expect(execution).toBe("Unknown");
      expect(execution).not.toMatch(/not run|failed|did not run/i);
    },
  );
});
