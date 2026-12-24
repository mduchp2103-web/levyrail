import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { PolicyScreen } from "../src/PolicyScreen.js";
import type { PolicyApi, PolicyVersion } from "../src/policy.js";

afterEach(cleanup);

const BASE = { document_hash: "a".repeat(64), created_at: "2026-12-02T09:30:00.000Z" };
const WORDPRESS: PolicyVersion = {
  ...BASE,
  version: 3,
  document: {
    schema: "levyrail.policy.v1",
    default: "REQUIRE_APPROVAL",
    rules: [
      {
        id: "small-posts",
        effect: "ALLOW",
        when: {
          action_type: ["cms.wordpress.*"],
          estimated_cost: { currency: "EUR", lte_micros: "1500000" },
          target: { hosts: ["blog.example.com"], url_prefixes: ["https://blog.example.com/wp"] },
          time_utc: { days: ["mon", "tue"], from: "09:00", to: "17:00" },
        },
      },
      { id: "no-money-moves", effect: "DENY" },
    ],
  },
};
const apiOf = (answer: () => Promise<PolicyVersion>): PolicyApi => ({ getPolicy: answer });
const text = () => document.body.textContent;
const ANY_CLAIM =
  /denied|refused|approval is needed|every action needs|no policy has been published|runs with no approval/i;

describe("the Policy screen (docs/lev-005/screen-policy.md, PR 1)", () => {
  it("says there is no policy, and what the spec says follows from it", async () => {
    render(<PolicyScreen api={apiOf(() => Promise.resolve({ version: null }))} />);
    await screen.findByText(
      "No policy has been published. Every action needs a person's approval.",
    );
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("shows the version, the hash, the default and the rules in document order", async () => {
    render(<PolicyScreen api={apiOf(() => Promise.resolve(WORDPRESS))} />);
    await screen.findByText(/^Version 3/);
    expect(text()).toContain(`${"a".repeat(12)}…`);
    expect(text()).toContain("2 Dec 2026, 09:30 UTC");
    expect(text()).toContain("When no rule matches: ask a person (REQUIRE_APPROVAL)");
    const rules = screen.getAllByRole("listitem").filter((li) => li.dataset["rule"] !== undefined);
    expect(rules.map((li) => li.dataset["rule"])).toEqual(["small-posts", "no-money-moves"]);
  });

  it("marks an ALLOW rule as running without approval, and an empty `when` as every action", async () => {
    render(<PolicyScreen api={apiOf(() => Promise.resolve(WORDPRESS))} />);
    await screen.findByText(/^Version 3/);
    const allow = document.querySelector('[data-rule="small-posts"]')?.textContent ?? "";
    expect(allow).toContain("ALLOW");
    expect(allow).toContain(
      "no approval is needed when it matches, unless a DENY or REQUIRE_APPROVAL rule also matches",
    );
    expect(allow).toContain("cms.wordpress.*");
    expect(allow).toContain("blog.example.com");
    expect(allow).toContain("https://blog.example.com/wp");
    expect(allow).toContain("mon, tue");
    expect(allow).toContain("09:00");
    expect(allow).toContain("17:00");
    expect(allow).toContain("estimated cost at most 1.50 EUR");
    const deny = document.querySelector('[data-rule="no-money-moves"]')?.textContent ?? "";
    expect(deny).toContain("DENY");
    expect(deny).toContain("every action");
    expect(deny).not.toContain("no approval is needed");
  });

  it("keeps a cost bound above 2^53 exact", async () => {
    const big: PolicyVersion = {
      ...BASE,
      version: 4,
      document: {
        schema: "levyrail.policy.v1",
        default: "DENY",
        rules: [
          {
            id: "big",
            effect: "REQUIRE_APPROVAL",
            when: { estimated_cost: { currency: "USD", gte_micros: "9007199254740993" } },
          },
        ],
      },
    };
    render(<PolicyScreen api={apiOf(() => Promise.resolve(big))} />);
    await screen.findByText(/^Version 4/);
    expect(text()).toContain("estimated cost at least 9007199254.740993 USD");
  });

  it("shows an amount it cannot read as the server sent it, never a guess", async () => {
    const odd: PolicyVersion = {
      ...BASE,
      version: 5,
      document: {
        schema: "levyrail.policy.v1",
        default: "DENY",
        rules: [
          {
            id: "odd",
            effect: "DENY",
            when: { estimated_cost: { currency: "EUR", lte_micros: "1.5e6" } },
          },
        ],
      },
    };
    render(<PolicyScreen api={apiOf(() => Promise.resolve(odd))} />);
    await screen.findByText(/^Version 5/);
    expect(text()).toContain("1.5e6");
  });

  it.each([
    ["500", new ApiProblem({ status: 500, code: "internal" })],
    ["429", new ApiProblem({ status: 429, code: "rate_limited" })],
    ["a proxy page", new ApiProblem({ status: 200, code: "invalid_response" })],
    ["a network error", new TypeError("Failed to fetch")],
  ])(
    "%s: the policy could not be read, and nothing is claimed about what decides",
    async (_, err) => {
      render(<PolicyScreen api={apiOf(() => Promise.reject(err))} />);
      await screen.findByText("Could not read the policy.");
      expect(text()).not.toMatch(ANY_CLAIM);
      expect(screen.queryByText(/^Version/)).toBeNull();
    },
  );

  it("Try again reads it again, and shows what the second read said", async () => {
    let calls = 0;
    const api = apiOf(() =>
      ++calls === 1 ? Promise.reject(new TypeError("x")) : Promise.resolve(WORDPRESS),
    );
    render(<PolicyScreen api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText(/^Version 3/);
    expect(screen.queryByText("Could not read the policy.")).toBeNull();
  });

  it("while a second read is in flight there is no button, so two reads never overlap", async () => {
    const waiting: ((v: PolicyVersion) => void)[] = [];
    let calls = 0;
    const api = apiOf(() =>
      ++calls === 1
        ? Promise.reject(new TypeError("x"))
        : new Promise((resolve) => waiting.push(resolve)),
    );
    render(<PolicyScreen api={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText("Loading the policy…");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText("Could not read the policy.")).toBeNull();
    waiting[0]?.(WORDPRESS);
    await screen.findByText(/^Version 3/);
    expect(calls).toBe(2);
  });

  it("says that a new version never re-decides actions already proposed", async () => {
    render(<PolicyScreen api={apiOf(() => Promise.resolve(WORDPRESS))} />);
    await screen.findByText(/^Version 3/);
    expect(text()).toContain(
      "A new version never changes the decision of an action already proposed",
    );
  });

  it("sends nothing but the read: no tenant identifier is an input of the screen", async () => {
    const seen: unknown[][] = [];
    const api: PolicyApi = {
      getPolicy: (...args: unknown[]) => {
        seen.push(args);
        return Promise.resolve({ version: null });
      },
    };
    render(<PolicyScreen api={api} />);
    await screen.findByText(/^No policy/);
    expect(seen).toEqual([[]]);
  });

  it("a condition that cannot be checked counts against the caller, and the screen says so once", async () => {
    render(<PolicyScreen api={apiOf(() => Promise.resolve(WORDPRESS))} />);
    await screen.findByText(/^Version 3/);
    expect(text()).toContain(
      "A condition that cannot be checked (no estimate, another currency, no target) never makes an ALLOW rule match and always makes a DENY or REQUIRE_APPROVAL rule match.",
    );
  });

  it("never says 'every action' for a `when` that holds a condition this page does not know", async () => {
    const future = {
      ...BASE,
      version: 6,
      document: {
        schema: "levyrail.policy.v1",
        default: "DENY",
        rules: [
          { id: "later", effect: "ALLOW", when: { weekday_only: true } },
          { id: "empty", effect: "DENY", when: {} },
          { id: "absent", effect: "REQUIRE_APPROVAL" },
          {
            id: "mixed",
            effect: "DENY",
            when: { action_type: ["a.b"], region: ["eu"] },
          },
        ],
      },
    } as unknown as PolicyVersion;
    render(<PolicyScreen api={apiOf(() => Promise.resolve(future))} />);
    await screen.findByText(/^Version 6/);
    const rule = (id: string) => document.querySelector(`[data-rule="${id}"]`)?.textContent ?? "";
    expect(rule("later")).toContain("a condition this page cannot show: weekday_only");
    expect(rule("later")).not.toContain("every action");
    expect(rule("empty")).toContain("every action");
    expect(rule("absent")).toContain("every action");
    expect(rule("mixed")).toContain("action type: a.b");
    expect(rule("mixed")).toContain("a condition this page cannot show: region");
  });

  it("reads a window that wraps midnight as starting on its day and ending the next day", async () => {
    const wrap: PolicyVersion = {
      ...BASE,
      version: 8,
      document: {
        schema: "levyrail.policy.v1",
        default: "DENY",
        rules: [
          {
            id: "night",
            effect: "REQUIRE_APPROVAL",
            when: { time_utc: { days: ["fri"], from: "22:00", to: "06:00" } },
          },
        ],
      },
    };
    render(<PolicyScreen api={apiOf(() => Promise.resolve(wrap))} />);
    await screen.findByText(/^Version 8/);
    const night = document.querySelector('[data-rule="night"]')?.textContent ?? "";
    expect(night).toContain("starting on fri at 22:00, until 06:00 the next day");
    expect(night).toContain("REQUIRE_APPROVAL: a person decides");
  });

  it("shows when the policy was read, apart from when it was published", async () => {
    render(
      <PolicyScreen
        api={apiOf(() => Promise.resolve(WORDPRESS))}
        now={() => new Date("2026-12-02T15:00:00Z")}
      />,
    );
    await screen.findByText(/^Version 3/);
    expect(text()).toContain("Read at 2 Dec 2026, 15:00 UTC");
  });

  it("an answer for the old api never shows after the screen reads another (tenant switch, late answer)", async () => {
    const late: ((v: PolicyVersion) => void)[] = [];
    const apiA = apiOf(() => new Promise((resolve) => late.push(resolve)));
    const apiB = apiOf(() => Promise.resolve({ version: null }));
    const { rerender } = render(<PolicyScreen api={apiA} />);
    rerender(<PolicyScreen api={apiB} />);
    await screen.findByText(
      "No policy has been published. Every action needs a person's approval.",
    );
    late[0]?.(WORDPRESS); // the first tenant's answer arrives last
    await Promise.resolve();
    expect(screen.queryByText(/^Version 3/)).toBeNull();
    expect(document.querySelector('[data-rule="small-posts"]')).toBeNull();
  });

  it("the first tenant's rules are gone as soon as the second is read, not after", async () => {
    const hold: ((v: PolicyVersion) => void)[] = [];
    const apiA = apiOf(() => Promise.resolve(WORDPRESS));
    const apiB = apiOf(() => new Promise((resolve) => hold.push(resolve)));
    const { rerender } = render(<PolicyScreen api={apiA} />);
    await screen.findByText(/^Version 3/);
    rerender(<PolicyScreen api={apiB} />);
    await screen.findByText("Loading the policy…");
    expect(document.querySelector('[data-rule="small-posts"]')).toBeNull();
    hold[0]?.({ version: null });
    await screen.findByText(/^No policy has been published/);
  });

  it("an answer that arrives after the screen is gone is dropped without a warning", async () => {
    const late: ((v: PolicyVersion) => void)[] = [];
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => errors.push(a));
    const { unmount } = render(
      <PolicyScreen api={apiOf(() => new Promise((resolve) => late.push(resolve)))} />,
    );
    unmount();
    late[0]?.(WORDPRESS);
    await Promise.resolve();
    spy.mockRestore();
    expect(errors).toEqual([]);
  });

  it("never says 'every action' for an unknown key nested inside a known condition (C6 review)", async () => {
    const nested = {
      ...BASE,
      version: 9,
      document: {
        schema: "levyrail.policy.v1",
        default: "DENY",
        rules: [
          { id: "ports", effect: "DENY", when: { target: { ports: [22] } } },
          {
            id: "lt",
            effect: "DENY",
            when: { estimated_cost: { currency: "EUR", lt_micros: "5" } },
          },
          {
            id: "paths",
            effect: "DENY",
            when: {
              action_type: ["a.b"],
              target: { hosts: ["x.example.com"], paths: ["/admin"] },
            },
          },
          { id: "bare", effect: "DENY", when: { estimated_cost: { currency: "EUR" } } },
          { id: "emptytarget", effect: "DENY", when: { target: {} } },
        ],
      },
    } as unknown as PolicyVersion;
    render(<PolicyScreen api={apiOf(() => Promise.resolve(nested))} />);
    await screen.findByText(/^Version 9/);
    const rule = (id: string) => document.querySelector(`[data-rule="${id}"]`)?.textContent ?? "";
    expect(rule("ports")).toContain("a condition this page cannot show: target.ports");
    expect(rule("lt")).toContain("a condition this page cannot show: estimated_cost.lt_micros");
    expect(rule("paths")).toContain("host: x.example.com");
    expect(rule("paths")).toContain("a condition this page cannot show: target.paths");
    expect(rule("bare")).toContain("a condition this page cannot show: estimated_cost");
    expect(rule("emptytarget")).toContain("a condition this page cannot show: target");
    for (const id of ["ports", "lt", "paths", "bare", "emptytarget"])
      expect(rule(id)).not.toContain("every action");
  });
});
