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
    expect(cells.slice(3, 6)).toEqual(["AUTHORIZED", "NOT_STARTED", "NOT_CHECKED"]);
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
    await screen.findByText("AUTHORIZED", { selector: "td" });
    waiting[0]?.(); // … then the late PENDING answer
    await new Promise((r) => setTimeout(r, 0));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain("AUTHORIZED");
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
});
