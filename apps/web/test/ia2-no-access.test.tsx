// IA v2 states: a list the person's role may not read (403 insufficient_role or forbidden_scope)
// says so, with no "Try again": reading again can not change the answer. Any other failure keeps
// "Could not load" and its retry.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { actionTypeWords } from "../src/action-type-words.js";
import { ActionQueue } from "../src/ActionQueue.js";
import { Activity } from "../src/Activity.js";
import { ApiProblem } from "../src/api.js";
import { OverviewActions } from "../src/OverviewActions.js";
import type { PlannedApi } from "../src/planned.js";
import { ACTION_A1, ACTION_B1, HASH_A, HASH_B, SITE_A, SITE_B, action } from "./fixtures.js";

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
const NO_ACCESS = /your role in this workspace cannot see the actions/i;

describe.each(PAGES)("%s: a list the role may not read", (_page, page) => {
  it("403 insufficient_role: a neutral status naming the role, with no Try again", async () => {
    render(page(refusing(403, "insufficient_role")));
    const line = await screen.findByText(NO_ACCESS);
    expect(line.textContent).toContain("An owner of this workspace can change your role.");
    const state = line.closest(".lr-no-access");
    expect(state?.getAttribute("role")).toBe("status");
    expect(state?.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText("Could not load the actions.")).toBeNull();
  });

  it("403 forbidden_scope: the same state, with no role clause (a scope is not a role)", async () => {
    render(page(refusing(403, "forbidden_scope")));
    const line = await screen.findByText(/cannot see the actions/i);
    expect(line.textContent).not.toMatch(/role/i);
    expect(line.closest(".lr-no-access")?.getAttribute("role")).toBe("status");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it.each([
    [500, "internal"],
    [403, "account_locked"],
    [404, "not_found"],
  ])("%i %s: still could not load, with Try again", async (status, code) => {
    render(page(refusing(status, code)));
    expect(await screen.findByText("Could not load the actions.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(/cannot see the actions/i)).toBeNull();
  });

  it("a network failure: still could not load, with Try again", async () => {
    render(page({ listActions: () => Promise.reject(new TypeError("network")) }));
    expect(await screen.findByText("Could not load the actions.")).toBeTruthy();
    expect(screen.queryByText(/cannot see the actions/i)).toBeNull();
  });
});

describe.each([
  ["Approvals", (api: Api) => <ActionQueue api={api} />],
  ["Activity", (api: Api) => <Activity api={api} />],
] as const)("%s: a later page the role may not read", (_page, page) => {
  it.each([
    ["org A", ACTION_A1, SITE_A, HASH_A],
    ["org B", ACTION_B1, SITE_B, HASH_B],
  ])(
    "%s: the list gives way to the no-access state, with no retry",
    async (_org, id, site, hash) => {
      const first = action(id, site, hash).status;
      let calls = 0;
      const api: Api = {
        listActions: () =>
          ++calls === 1
            ? Promise.resolve({ data: [first], next_cursor: "c2" })
            : Promise.reject(new ApiProblem({ status: 403, code: "insufficient_role" })),
      };
      render(page(api));
      await screen.findByRole("link", {
        name: (n) => n === first.type || n === actionTypeWords(first.type),
      });
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
      expect(await screen.findByText(NO_ACCESS)).toBeTruthy();
      expect(
        screen.queryByRole("link", {
          name: (n) => n === first.type || n === actionTypeWords(first.type),
        }),
      ).toBeNull();
      expect(screen.queryByRole("table")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      expect(screen.queryByText(/could not load more/i)).toBeNull();
    },
  );
});

it("Approvals: a first read the role may not make shows no table above the line", async () => {
  render(<ActionQueue api={refusing(403, "insufficient_role")} />);
  await screen.findByText(NO_ACCESS);
  expect(screen.queryByRole("table")).toBeNull();
});

describe("a stacked list on a phone", () => {
  it("draws no line under its one empty row (C12 OK 8005128069)", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "ui", "ui.css"),
      "utf8",
    );
    const phone = css.slice(css.indexOf("@media (max-width: 640px)"));
    expect(phone).toMatch(
      /\.lr-table\.lr-table\.lr-table--stack tr:has\(> \.lr-table-empty\)\s*\{\s*border-bottom: 0;\s*\}/,
    );
  });
});
