import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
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
const ANY_CLAIM = /denied|approval is needed|every action needs|no policy has been published/i;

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
    expect(text()).toContain("a".repeat(64));
    expect(text()).toContain("2026-12-02T09:30:00.000Z");
    expect(text()).toContain("When no rule matches: REQUIRE_APPROVAL");
    const rules = screen.getAllByRole("listitem").filter((li) => li.dataset["rule"] !== undefined);
    expect(rules.map((li) => li.dataset["rule"])).toEqual(["small-posts", "no-money-moves"]);
  });

  it("marks an ALLOW rule as running without approval, and an empty `when` as every action", async () => {
    render(<PolicyScreen api={apiOf(() => Promise.resolve(WORDPRESS))} />);
    await screen.findByText(/^Version 3/);
    const allow = document.querySelector('[data-rule="small-posts"]')?.textContent ?? "";
    expect(allow).toContain("ALLOW");
    expect(allow).toContain("runs with no approval when it matches");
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
    expect(deny).not.toContain("runs with no approval");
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
});
