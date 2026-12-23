import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi, type FakeOrg } from "../src/fake-api.js";
import type { ActionList, ActionListQuery } from "../src/planned.js";
import {
  ACTION_A1,
  ACTION_A2,
  ACTION_B1,
  HASH_A,
  ORG_A,
  ORG_B,
  SITE_A,
  SITE_B,
} from "./fixtures.js";
import { action, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const SITE_A2 = "00000000-0000-4000-8000-0000000000a2";
const cell = (text: string) => screen.findByText(text, { selector: "td" });
const rows = () => screen.getAllByRole("row").slice(1);
const select = (label: RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

function signedIn(orgId: string, orgs: FakeOrg[] = twoOrgs()) {
  const api = createFakeApi(orgs);
  api.signInAs(orgId);
  return api;
}

describe("work queue (spec LEV-005 §3.1, §3.4)", () => {
  it("lists the pending actions of the signed-in org, and nothing of the other org", async () => {
    render(<ActionQueue api={signedIn(ORG_A)} />);
    await cell(SITE_A);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.querySelector("a")?.getAttribute("href")).toBe(`/actions/${ACTION_A1}`);
    expect(document.body.innerHTML).not.toContain(SITE_B);
    expect(document.body.innerHTML).not.toContain(ACTION_B1);
    cleanup();
    render(<ActionQueue api={signedIn(ORG_B)} />);
    await cell(SITE_B);
    expect(document.body.innerHTML).not.toContain(ACTION_A1);
  });

  it("shows the three status axes separately, and every state when asked", async () => {
    render(<ActionQueue api={signedIn(ORG_A)} />);
    await cell(SITE_A);
    select(/^State/, "");
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    const cells = [...(rows()[1]?.querySelectorAll("td") ?? [])].map((td) => td.textContent);
    expect(cells.slice(3, 6)).toEqual(["Authorized", "Queued", "Not checked"]);
    expect(rows()[1]?.querySelector("a")?.getAttribute("href")).toBe(`/actions/${ACTION_A2}`);
  });

  it("filters the loaded actions by site", async () => {
    const orgs = twoOrgs();
    orgs[0]?.actions.push(action("00000000-0000-4000-8000-000000000a03", SITE_A2, HASH_A));
    render(<ActionQueue api={signedIn(ORG_A, orgs)} />);
    await cell(SITE_A2);
    expect(rows()).toHaveLength(2);
    select(/^Site/, SITE_A2);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain(SITE_A2);
  });

  it("pages with the cursor of the previous answer", async () => {
    const orgs = twoOrgs();
    for (let i = 10; i < 39; i++)
      orgs[0]?.actions.push(action(`00000000-0000-4000-8000-000000000a${i}`, SITE_A, HASH_A));
    render(<ActionQueue api={signedIn(ORG_A, orgs)} />);
    await waitFor(() => {
      expect(rows()).toHaveLength(25);
    });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => {
      expect(rows()).toHaveLength(30);
    });
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("drops the answer to an earlier filter that arrives late", async () => {
    const fake = signedIn(ORG_A);
    const waiting: (() => void)[] = [];
    const api = {
      listActions: (q?: ActionListQuery) =>
        new Promise<ActionList>((resolve, reject) => {
          waiting.push(() => {
            fake.listActions(q).then(resolve, reject);
          });
        }),
    };
    render(<ActionQueue api={api} />);
    select(/^State/, "AUTHORIZED");
    waiting[1]?.(); // the AUTHORIZED answer first …
    await screen.findByText("Authorized", { selector: "td > .lr-badge" });
    waiting[0]?.(); // … then the late PENDING answer
    await new Promise((r) => setTimeout(r, 0));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain("Authorized");
  });

  it("a failed load says so and can be retried; an empty list says so", async () => {
    const fake = signedIn(ORG_A);
    let fail = true;
    const api = {
      listActions: (q?: ActionListQuery) =>
        fail ? Promise.reject(new Error("network")) : fake.listActions(q),
    };
    render(<ActionQueue api={api} />);
    await screen.findByRole("alert");
    expect(screen.queryByText("No actions.")).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await cell(SITE_A);
    select(/^State/, "EXPIRED");
    await screen.findByText("No actions.");
  });

  it("a new filter clears the rows of the previous one at once, and the site selection with them", async () => {
    const fake = signedIn(ORG_A);
    let hold = false;
    const api = {
      listActions: (q?: ActionListQuery) =>
        hold ? new Promise<ActionList>(() => undefined) : fake.listActions(q),
    };
    render(<ActionQueue api={api} />);
    await cell(SITE_A);
    select(/^Site/, SITE_A);
    hold = true;
    select(/^State/, "AUTHORIZED");
    expect(screen.queryAllByRole("row")).toHaveLength(1); // the header only
    hold = false;
    select(/^State/, "");
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    // The same site is in the new list, yet the selection of the previous filter is gone.
    expect(screen.getByLabelText<HTMLSelectElement>(/^Site/).value).toBe("");
  });

  it("a failed 'Load more' is retried from the same cursor; a row sent twice is shown once", async () => {
    const first = action(ACTION_A1, SITE_A, HASH_A).status;
    const second = action(ACTION_A2, SITE_A, HASH_A).status;
    const asked: (string | undefined)[] = [];
    let fail = true;
    const api = {
      listActions: (q?: ActionListQuery): Promise<ActionList> => {
        asked.push(q?.cursor);
        if (q?.cursor === undefined) return Promise.resolve({ data: [first], next_cursor: "c1" });
        if (fail) return Promise.reject(new Error("network"));
        return Promise.resolve({ data: [first, second], next_cursor: null });
      },
    };
    render(<ActionQueue api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    fail = false;
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    expect(asked).toEqual([undefined, "c1", "c1"]);
    expect(rows().map((r) => r.querySelector("a")?.getAttribute("href"))).toEqual([
      `/actions/${ACTION_A1}`,
      `/actions/${ACTION_A2}`,
    ]);
  });

  it("a delegated action without site and post is listed, and is not a site filter option", async () => {
    const orgs = twoOrgs();
    const delegated = action("00000000-0000-4000-8000-000000000a07", SITE_A, HASH_A);
    Object.assign(delegated.status, { workflow_id: null, site_id: null, post_id: null });
    orgs[0]?.actions.push(delegated);
    render(<ActionQueue api={signedIn(ORG_A, orgs)} />);
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    const cells = [...(rows()[1]?.querySelectorAll("td") ?? [])].map((td) => td.textContent);
    expect(cells.slice(1, 3)).toEqual(["none", "none"]);
    const options = [...screen.getByLabelText(/^Site/).querySelectorAll("option")].map(
      (o) => o.textContent,
    );
    expect(options).toEqual(["All", SITE_A]);
    // Under a site, an action without a site is not listed.
    fireEvent.change(screen.getByLabelText(/^Site/), { target: { value: SITE_A } });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain(SITE_A);
  });
});
