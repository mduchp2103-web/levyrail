// IA v2 states: a list the person's role may not read (403 insufficient_role or forbidden_scope)
// says so, with no "Try again": reading again can not change the answer. Any other failure keeps
// "Could not load" and its retry.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { Activity } from "../src/Activity.js";
import { ApiProblem } from "../src/api.js";
import { OverviewActions } from "../src/OverviewActions.js";
import type { PlannedApi } from "../src/planned.js";

afterEach(cleanup);

type Api = Pick<PlannedApi, "listActions">;
const refusing = (status: number, code: string): Api => ({
  listActions: () => Promise.reject(new ApiProblem({ status, code })),
});
const PAGES: readonly [string, (api: Api) => React.ReactElement][] = [
  ["Approvals", (api) => <ActionQueue api={api} />],
  ["Activity", (api) => <Activity api={api} />],
  [
    "Overview",
    (api) => (
      <OverviewActions
        api={api}
        title="Recent actions"
        query={{}}
        limit={5}
        allHref="/activity"
        empty="No actions yet."
      />
    ),
  ],
];
const NO_ACCESS = /your role in this workspace can not see the actions/i;

describe.each(PAGES)("%s: a list the role may not read", (_page, page) => {
  it.each([
    [403, "insufficient_role"],
    [403, "forbidden_scope"],
  ])("%i %s: says so, with no Try again", async (status, code) => {
    render(page(refusing(status, code)));
    expect(await screen.findByText(NO_ACCESS)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText("Could not load the actions.")).toBeNull();
  });

  it.each([
    [500, "internal"],
    [403, "account_locked"],
    [404, "not_found"],
  ])("%i %s: still could not load, with Try again", async (status, code) => {
    render(page(refusing(status, code)));
    expect(await screen.findByText("Could not load the actions.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(NO_ACCESS)).toBeNull();
  });

  it("a network failure: still could not load, with Try again", async () => {
    render(page({ listActions: () => Promise.reject(new TypeError("network")) }));
    expect(await screen.findByText("Could not load the actions.")).toBeTruthy();
    expect(screen.queryByText(NO_ACCESS)).toBeNull();
  });
});
