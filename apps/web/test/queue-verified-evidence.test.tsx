import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

// Walk 20: the Approvals list showed a green "Verified" for any VERIFIED from the API, while
// Activity, Overview, the action page and the receipt read a VERIFIED without stored evidence as
// UNKNOWN (hard rule 6). The list now follows the same rule.
function queue(orgId: string, evidenceLevel: "self_reported" | "observed" | "verified" | null) {
  const api = createFakeApi(twoOrgs());
  api.signInAs(orgId);
  render(
    <ActionQueue
      api={{
        listActions: (q) =>
          api.listActions(q).then((page) => ({
            ...page,
            data: page.data.map((a) => ({
              ...a,
              evidence_level: evidenceLevel,
              status: {
                ...a.status,
                authorization: "AUTHORIZED" as const,
                execution: "SUCCEEDED" as const,
                verification: "VERIFIED" as const,
              },
            })),
          })),
      }}
    />,
  );
}

async function verificationCell(site: string) {
  await screen.findByText(site, { selector: "td" });
  return screen.getAllByRole("row")[1]?.querySelector('td[data-label="Verification"]');
}

describe("Approvals: VERIFIED only with stored evidence", () => {
  it.each([
    [ORG_A, SITE_A, null],
    [ORG_B, SITE_B, "self_reported" as const],
  ])("org %s: a VERIFIED without evidence reads Unknown, not green", async (org, site, level) => {
    queue(org, level);
    const td = await verificationCell(site);
    expect(td?.textContent).toBe("Outcome unknown");
    // The attribute agrees with the word: no VERIFIED claim is left in the DOM (C7 S1).
    expect(td?.getAttribute("data-status")).toBe("UNKNOWN");
    expect(td?.querySelector(".lr-badge--success")).toBeNull();
  });

  it.each([
    [ORG_A, SITE_A],
    [ORG_B, SITE_B],
  ])("org %s: a VERIFIED with evidence_level verified stays Verified", async (org, site) => {
    queue(org, "verified");
    const td = await verificationCell(site);
    expect(td?.textContent).toBe("Verified");
    expect(td?.getAttribute("data-status")).toBe("VERIFIED");
  });
});
