import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { statusLabel } from "../src/ui/Badge.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

function queue(orgId: string) {
  const api = createFakeApi(twoOrgs());
  api.signInAs(orgId);
  render(<ActionQueue api={api} />);
}

/** The three state cells of the first row, in column order. */
async function stateCells(site: string) {
  await screen.findByText(site, { selector: "td" });
  const row = screen.getAllByRole("row")[1];
  return ["Authorization", "Execution", "Verification"].map((label) =>
    row?.querySelector(`td[data-label="${label}"]`),
  );
}

describe("Approvals: the three states as status pills (C12 components)", () => {
  it.each([
    [ORG_A, SITE_A],
    [ORG_B, SITE_B],
  ])("org %s: each state is a pill that keeps the API's word", async (org, site) => {
    queue(org);
    const cells = await stateCells(site);
    for (const td of cells) {
      const pill = td?.querySelector(".lr-badge");
      expect(pill).not.toBeNull();
      // The word is the mechanical reading of the API's state, which stays in data-status.
      expect(pill?.textContent).toBe(td?.textContent);
      expect(td?.getAttribute("data-status")).toMatch(/^[A-Z_]+$/);
      expect(pill?.textContent).toBe(statusLabel(td?.getAttribute("data-status") ?? ""));
    }
  });

  it("PENDING is a warning, NOT_STARTED and NOT_CHECKED neutral: none is green", async () => {
    queue(ORG_A);
    const [auth, exec, verify] = await stateCells(SITE_A);
    expect(auth?.textContent).toBe("Pending");
    expect(auth?.querySelector(".lr-badge--warning")).not.toBeNull();
    expect(exec?.querySelector(".lr-badge--neutral")).not.toBeNull();
    expect(verify?.querySelector(".lr-badge--neutral")).not.toBeNull();
    expect(document.querySelector(".lr-badge--success")).toBeNull();
  });

  it("Load more is the shared secondary button", async () => {
    const api = createFakeApi(twoOrgs());
    api.signInAs(ORG_A);
    render(
      <ActionQueue
        api={{
          listActions: (q) => api.listActions(q).then((page) => ({ ...page, next_cursor: "next" })),
        }}
      />,
    );
    const more = await screen.findByRole("button", { name: "Load more" });
    expect(more.className).toContain("lr-btn--secondary");
    expect(more.getAttribute("type")).toBe("button");
  });
});
