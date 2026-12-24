import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

// Walk 20: rows already decided or run still said "Offer ends 1 Jan 2099", under a hint that says
// the action will not run after that time. As on the action page, only a PENDING request shows it.
type Auth = "PENDING" | "AUTHORIZED" | "REJECTED" | "CANCELLED" | "EXPIRED";

function queue(orgId: string, authorization: Auth) {
  const api = createFakeApi(twoOrgs());
  api.signInAs(orgId);
  render(
    <ActionQueue
      api={{
        listActions: (q) =>
          api.listActions(q).then((page) => ({
            ...page,
            data: page.data.map((a) => ({ ...a, status: { ...a.status, authorization } })),
          })),
      }}
    />,
  );
}

async function offerCell(site: string) {
  await screen.findByText(site, { selector: "td" });
  return screen.getAllByRole("row")[1]?.querySelector('td[data-label="Offer ends"]');
}

describe.each([
  [ORG_A, SITE_A],
  [ORG_B, SITE_B],
])("Approvals: Offer ends (org %s)", (org, site) => {
  it("PENDING: the offer's end is a <time>", async () => {
    queue(org, "PENDING");
    expect((await offerCell(site))?.querySelector("time")).not.toBeNull();
  });

  it.each(["AUTHORIZED", "REJECTED", "CANCELLED", "EXPIRED"] as const)(
    "%s: no offer is left to end, so the cell is a dash",
    async (authorization) => {
      queue(org, authorization);
      const td = await offerCell(site);
      expect(td?.querySelector("time")).toBeNull();
      // The dash is seen, not heard; the words are heard, not seen (review S1).
      expect(td?.querySelector('[aria-hidden="true"]')?.textContent).toBe("—");
      expect(td?.querySelector(".lr-visually-hidden")?.textContent).toBe("None: already decided");
    },
  );
});
