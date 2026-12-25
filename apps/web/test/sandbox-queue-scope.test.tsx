// The SANDBOX legend of the work queue follows the rows shown (#1169 review nits 1 and 2): a site
// filter that hides the sandbox row also hides the legend, and in each of two workspaces exactly
// its own sandbox row is marked, both read through the component, not only the fake's isolation.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi, type FakeOrg } from "../src/fake-api.js";
import {
  ACTION_A1,
  HASH_A,
  HASH_B,
  ORG_A,
  ORG_B,
  SITE_A,
  SITE_B,
  action,
  twoOrgs,
} from "./fixtures.js";

afterEach(cleanup);

const SITE_A2 = "00000000-0000-4000-8000-0000000000a2";
const SITE_B2 = "00000000-0000-4000-8000-0000000000b2";
const ACTION_A3 = "00000000-0000-4000-8000-000000000a03";
const ACTION_B3 = "00000000-0000-4000-8000-000000000b03";

/** Each org has a second site with one more action; the actions in `sandboxed` carry the flag. */
function apiFor(org: string, sandboxed: readonly string[]) {
  const orgs: FakeOrg[] = twoOrgs();
  orgs[0]?.actions.push(action(ACTION_A3, SITE_A2, HASH_A));
  orgs[1]?.actions.push(action(ACTION_B3, SITE_B2, HASH_B));
  const fake = createFakeApi(orgs);
  fake.signInAs(org);
  return {
    ...fake,
    listActions: async (q?: Parameters<typeof fake.listActions>[0]) => {
      const page = await fake.listActions(q);
      return {
        ...page,
        data: page.data.map((a) =>
          sandboxed.includes(a.action_id)
            ? { ...a, type: "http.request", sandbox: true }
            : { ...a, sandbox: false },
        ),
      };
    },
  };
}

/** The first cell of each body row, keyed by the row's site. */
const marks = (): Record<string, string> =>
  Object.fromEntries(
    screen
      .getAllByRole("row")
      .slice(1)
      .map((r) => {
        const cells = within(r).getAllByRole("cell");
        return [cells[1]?.textContent ?? "", cells[0]?.textContent ?? ""] as const;
      }),
  );

describe("the SANDBOX legend follows the rows shown", () => {
  it("a site filter that hides the sandbox row hides the legend too", async () => {
    render(<ActionQueue api={apiFor(ORG_A, [ACTION_A1])} />);
    await screen.findByText(SITE_A2, { selector: "td" });
    expect(screen.getByText(/^Rows marked SANDBOX/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Site/), { target: { value: SITE_A2 } });
    expect(marks()).toEqual({ [SITE_A2]: "Publish a WordPress postcms.publish_post" });
    expect(document.body.textContent).not.toContain("SANDBOX");
    fireEvent.change(screen.getByLabelText(/^Site/), { target: { value: SITE_A } });
    expect(marks()).toEqual({ [SITE_A]: "HTTP requesthttp.request · SANDBOX" });
    expect(screen.getByText(/^Rows marked SANDBOX/)).toBeTruthy();
  });

  it("in each of two workspaces, exactly its own sandbox row is marked", async () => {
    const sandboxed = [ACTION_A1, ACTION_B3];
    render(<ActionQueue api={apiFor(ORG_A, sandboxed)} />);
    await screen.findByText(SITE_A2, { selector: "td" });
    expect(marks()).toEqual({
      [SITE_A]: "HTTP requesthttp.request · SANDBOX",
      [SITE_A2]: "Publish a WordPress postcms.publish_post",
    });
    expect(document.body.innerHTML).not.toContain(ACTION_B3);
    cleanup();
    render(<ActionQueue api={apiFor(ORG_B, sandboxed)} />);
    await screen.findByText(SITE_B2, { selector: "td" });
    expect(marks()).toEqual({
      [SITE_B]: "Publish a WordPress postcms.publish_post",
      [SITE_B2]: "HTTP requesthttp.request · SANDBOX",
    });
    expect(document.body.innerHTML).not.toContain(ACTION_A1);
  });
});
