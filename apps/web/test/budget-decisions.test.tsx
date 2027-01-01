// ADR-004d (api-spec §4.4a), the dashboard's part: an owner sees what waits, settles a held cost
// with one of two decisions and clears a block, each with a note and only after the page has said
// what it does. Two workspaces, over the real client.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { createBudgetApi } from "../src/budget.js";
import { Budget } from "../src/Budget.js";
import { createBudgetDecisionsApi, type OpenBudget } from "../src/budget-decisions.js";

afterEach(cleanup);

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const SINCE = "2026-12-20T10:00:00.000Z";

/** One workspace: a real budget in its currency, one block and two held costs of its own. */
function workspace(n: number, currency: string) {
  const open: OpenBudget = {
    blocks: [
      {
        block_id: uuid(n + 1),
        currency,
        sandbox: false,
        since: SINCE,
        reason: "overage",
        operation_id: uuid(n + 2),
        action_id: uuid(n + 3),
      },
    ],
    held: [
      {
        operation_id: uuid(n + 4),
        action_id: uuid(n + 5),
        action_type: "cms.publish_post",
        currency,
        sandbox: false,
        held_micros: "1200000",
        metered: null,
        since: SINCE,
        reason: "no_cost_reported",
      },
      {
        operation_id: uuid(n + 6),
        action_id: null,
        action_type: null,
        currency,
        sandbox: true,
        held_micros: "3000000",
        metered: { amount_micros: "500000", currency },
        since: SINCE,
        reason: "usage_held_elsewhere",
      },
    ],
    next_cursor: null,
  };
  return { currency, open };
}
type Answer = { status: number; body: object } | "lost";

function show(
  { currency, open }: ReturnType<typeof workspace>,
  answers: { read?: Answer; write?: Answer; second?: OpenBudget } = {},
) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const answer = (a: Answer) =>
    a === "lost"
      ? Promise.reject(new TypeError("network down"))
      : Promise.resolve(
          new Response(JSON.stringify(a.body), {
            status: a.status,
            headers: {
              "Content-Type": a.status < 400 ? "application/json" : "application/problem+json",
            },
          }),
        );
  const client = createApiClient(
    (url, init) => {
      const path = url instanceof Request ? url.url : url.toString();
      const method = init?.method ?? "GET";
      calls.push({
        method,
        path,
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null,
      });
      if (path === "/v1/budget")
        return answer({
          status: 200,
          body: {
            currency,
            limit_micros: "10000000",
            spent_micros: "0",
            held_micros: "4200000",
            available_micros: "5800000",
            period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
            blocked: true,
            blocked_reason: "overage",
          },
        });
      if (method === "GET")
        return answer(
          answers.read ?? {
            status: 200,
            body: path.includes("cursor=") ? (answers.second ?? open) : open,
          },
        );
      return answer(answers.write ?? { status: 200, body: { budget_open: true } });
    },
    () => "csrf",
  );
  render(<Budget api={{ ...createBudgetApi(client), ...createBudgetDecisionsApi(client) }} />);
  const writes = () => calls.filter((c) => c.method === "POST");
  const reads = (path: string) => calls.filter((c) => c.method === "GET" && c.path === path).length;
  return { calls, writes, reads };
}
const problem = (status: number, code: string): Answer => ({
  status,
  body: { type: "about:blank", title: code, status, code },
});
const card = () => screen.findByRole("region", { name: "Waiting for an owner" });
const press = (name: string, nth = 0) => {
  const button = screen.getAllByRole("button", { name })[nth];
  if (button === undefined) throw new Error(`no button ${name}`);
  fireEvent.click(button);
};
const write = (text: string) => {
  fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
};

const ORGS = [
  { org: "A", ...workspace(0xa00, "EUR") },
  { org: "B", ...workspace(0xb00, "USD") },
];

describe.each(ORGS)("what waits for an owner, workspace $org", (mine) => {
  const { currency, open } = mine;
  const [block] = open.blocks;
  const [action, step] = open.held;
  if (!block || !action || !step) throw new Error("fixture");

  it("shows the block with its cause, and what is held apart from what was reported", async () => {
    show(mine);
    const region = await card();
    expect(region.textContent).toContain(`The budget in ${currency} since 20 Dec 2026, 10:00 UTC.`);
    expect(
      within(region).getByRole("link", { name: "Open the action that caused it" }),
    ).toHaveProperty("pathname", `/actions/${block.action_id ?? ""}`);
    const rows = [...region.querySelectorAll("dl")].map((d) => d.textContent);
    // Nothing reported is said so and never written as 0 (hard rule 7).
    expect(rows).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Held \\(an estimate, not a cost\\)1\\.2\\d* ${currency}Reported so farNothing yet$`,
        ),
      ),
      expect.stringMatching(
        new RegExp(`3\\.0\\d* ${currency}Reported so far0\\.5\\d* ${currency}$`),
      ),
    ]);
    expect(region.textContent).toContain("A generation step");
    expect(region.textContent).toContain("on the sandbox budget");
  });

  it.each([
    ["It was not charged", "not_charged", 0, "nothing is counted as spent"],
    ["Count the held amount", "charged_at_cap", 0, "the held amount, is counted as spent"],
    ["It was not charged", "not_charged", 1, "already reported stays spent"],
    ["Count the held amount", "charged_at_cap", 1, "already reported when that is more"],
  ] as const)(
    "%s (%s, cost %i): said in full, then sent once with the note",
    async (label, decision, nth, meaning) => {
      const { writes, reads } = show(mine);
      const region = await card();
      press(label, nth);
      expect(region.textContent).toContain(meaning);
      const save = screen.getByRole("button", { name: "Save this decision" });
      expect(save).toHaveProperty("disabled", true); // no note yet
      fireEvent.click(save);
      expect(writes()).toEqual([]);
      write("Checked the invoice");
      fireEvent.click(save);
      fireEvent.click(save);
      await screen.findByText("Saved. This cost no longer waits.");
      const cost = open.held[nth];
      expect(writes()).toEqual([
        {
          method: "POST",
          path: `/v1/budget/held/${cost?.operation_id ?? ""}/settle`,
          body: { decision, note: "Checked the invoice" },
        },
      ]);
      expect(reads("/v1/budget/open")).toBe(2);
      expect(reads("/v1/budget")).toBe(2);
      expect(document.activeElement?.textContent).toBe("Waiting for an owner");
    },
  );

  it.each([
    [true, "This budget accepts proposals again"],
    [false, "Another block of the same budget still stands"],
  ])("clears one block (budget open after it: %s)", async (budget_open, said) => {
    const { writes } = show(mine, { write: { status: 200, body: { budget_open } } });
    const region = await card();
    press("Clear this block");
    expect(region.textContent).toContain("It changes no amount and no limit");
    write("Read the overage");
    press("Clear the block");
    await screen.findByText(new RegExp(said));
    expect(writes()).toEqual([
      {
        method: "POST",
        path: `/v1/budget/blocks/${block.block_id}/clear`,
        body: { note: "Read the overage" },
      },
    ]);
  });

  it.each([
    ["cost_already_settled", problem(409, "cost_already_settled"), /was settled first/],
    ["execution_open", problem(409, "execution_open"), /still open/],
    ["insufficient_role", problem(403, "insufficient_role"), /only an owner/],
    ["not_found", problem(404, "not_found"), /no longer waits/],
    ["no answer", "lost", /not known whether this was saved/],
  ] as const)("%s: said, read again, never sent twice", async (_, answer, said) => {
    const { writes, reads } = show(mine, { write: answer });
    await card();
    press("It was not charged");
    write("Checked");
    press("Save this decision");
    expect((await screen.findByText(said)).getAttribute("role")).toBe("alert");
    await waitFor(() => {
      expect(reads("/v1/budget/open")).toBe(2);
    });
    expect(writes()).toHaveLength(1);
  });

  it("cancel sends nothing", async () => {
    const { writes } = show(mine);
    await card();
    press("Clear this block");
    write("x");
    press("Cancel");
    expect(screen.getByRole("button", { name: "Clear this block" })).toBeTruthy();
    expect(writes()).toEqual([]);
  });

  it("the next page adds its costs and keeps the first", async () => {
    show(
      { currency, open: { ...open, held: [action], next_cursor: "abc" } },
      { second: { ...open, held: [action, step], next_cursor: null } },
    );
    const region = await card();
    press("Show more held costs");
    await within(region).findByText("A generation step");
    expect(region.querySelectorAll("dl")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Show more held costs" })).toBeNull();
  });
});

it("a next page that fails is said, keeps the list, and can be tried again", async () => {
  const { currency, open } = workspace(0xb00, "USD");
  const answers: { read?: Answer; second?: OpenBudget } = {
    second: { ...open, next_cursor: null },
  };
  show({ currency, open: { ...open, held: open.held.slice(0, 1), next_cursor: "abc" } }, answers);
  const region = await card();
  answers.read = "lost";
  press("Show more held costs");
  await within(region).findByText(/this list is not complete/);
  expect(region.querySelectorAll("dl")).toHaveLength(1);
  delete answers.read;
  fireEvent.click(within(region).getByRole("button", { name: "Try again" }));
  await within(region).findByText("A generation step");
  expect(region.textContent).not.toContain("not complete");
});

it("anyone the server does not take for an owner sees the budget and no card", async () => {
  const { reads } = show(workspace(0xa00, "EUR"), { read: problem(403, "insufficient_role") });
  await screen.findByTestId("budget");
  await waitFor(() => {
    expect(reads("/v1/budget/open")).toBe(1);
  });
  expect(screen.queryByRole("region", { name: "Waiting for an owner" })).toBeNull();
  expect(screen.queryByRole("alert", { name: /owner/ })).toBeNull();
});

it("a read that fails is said, and nothing reads as 'nothing waits'", async () => {
  show(workspace(0xa00, "EUR"), { read: problem(500, "internal_error") });
  const region = await card();
  expect(region.textContent).toContain("Could not read what waits for an owner.");
  expect(region.textContent).not.toContain("Nothing waits");
});
