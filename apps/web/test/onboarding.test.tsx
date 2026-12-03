import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import { Onboarding } from "../src/Onboarding.js";
import type { ActionList } from "../src/planned.js";
import { twoAccounts } from "./fixtures-account.js";
import { ACTION_A1, HASH_A, ORG_A, SITE_A, USER_A, action } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

const OWN: ActionStatus = action(ACTION_A1, SITE_A, HASH_A).status;
const START = "2026-12-01T10:00:00.000Z";

/** The signed-in org's list is what `actions` holds; the test adds to it when the agent proposes. */
function setup() {
  const account = createFakeAccountApi(twoAccounts());
  account.signInAs(ORG_A);
  const creates: unknown[] = [];
  const polls: number[] = [];
  const state = { actions: [] as ActionStatus[], fail: null as null | (() => Error) };
  let time = Date.parse(START);
  const api = {
    listActions: (): Promise<ActionList> => {
      polls.push(time);
      if (state.fail !== null) return Promise.reject(state.fail());
      return Promise.resolve({ data: state.actions.slice(0, 1), next_cursor: null });
    },
    createApiKey: (body: Parameters<typeof account.createApiKey>[0]) => {
      creates.push(body);
      return account.createApiKey(body);
    },
  };
  return {
    api,
    state,
    creates,
    polls,
    now: () => new Date(time),
    pass: (seconds: number) => {
      time += seconds * 1000;
    },
  };
}
type Setup = ReturnType<typeof setup>;
const page = (s: Setup, api: Setup["api"] = s.api, userId = USER_A) => (
  <Onboarding api={api} userId={userId} workspace="Sample workspace" now={s.now} pollMs={5} />
);
/** Moves the fake clock inside `act`, so React applies the updates the timers cause. */
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const clock = () => screen.getByTestId("clock").textContent;
const waitingShown = () => screen.findByText("Waiting for your first action…");
const createKey = () => {
  fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
};

describe("onboarding: the agent key (ADR-005 §2.9)", () => {
  it("creates one agent key, shows it once, and it is gone after 'I have copied it'", async () => {
    const s = setup();
    render(page(s));
    createKey();
    const secret = (await screen.findByTestId("new-key")).textContent;
    expect(secret).toMatch(/^lr_test_[0-9a-z]{8}_.{43}$/);
    expect(s.creates).toEqual([{ kind: "agent", agent_name: "sample-agent" }]);
    expect(screen.getByText("read -rs LEVYRAIL_API_KEY && export LEVYRAIL_API_KEY")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/export LEVYRAIL_API_KEY=/); // never on a command line
    fireEvent.click(screen.getByRole("button", { name: "I have copied it" }));
    expect(document.body.innerHTML).not.toContain("lr_test_");
    expect(screen.queryByRole("button", { name: /Create the key/ })).toBeNull();
    const stored = Array.from({ length: window.localStorage.length }, (_, i) =>
      window.localStorage.getItem(window.localStorage.key(i) ?? ""),
    ).join(" ");
    expect(stored).not.toContain("lr_test_");
    expect(window.sessionStorage.length).toBe(0);
  });

  it.each([
    ["a network failure", () => new TypeError("network")],
    ["a 502", () => new ApiProblem({ status: 502, code: "unknown" })],
  ])("after %s the create is not repeated and is not said to have failed", async (_, failure) => {
    const s = setup();
    const api = {
      ...s.api,
      createApiKey: async (body: Parameters<Setup["api"]["createApiKey"]>[0]) => {
        await s.api.createApiKey(body);
        throw failure();
      },
    };
    render(page(s, api));
    createKey();
    expect((await screen.findByRole("alert")).textContent).toMatch(/a key may have been created/);
    expect(s.creates).toHaveLength(1);
    expect(screen.queryByTestId("new-key")).toBeNull();
  });

  it("a definite refusal says the key was not created", async () => {
    const s = setup();
    const api = {
      ...s.api,
      createApiKey: () =>
        Promise.reject(new ApiProblem({ status: 409, code: "key_limit_reached" })),
    };
    render(page(s, api));
    createKey();
    expect((await screen.findByRole("alert")).textContent).toMatch(/maximum number of live keys/);
  });
});

describe("onboarding: the sample script (api-spec §1.6, §4.1–§4.3)", () => {
  const body = () => {
    const script = screen.getByTestId("script").textContent;
    return JSON.parse(/-d '(.*)'$/s.exec(script)?.[1] ?? "null") as Record<string, unknown>;
  };

  it("proposes custom.hello with a string estimate, an expiry one hour from this visit, and no tenant id", async () => {
    const s = setup();
    window.localStorage.setItem(`levyrail.onboarding.started.${USER_A}`, "2026-11-27T10:00:00Z");
    render(page(s));
    await screen.findByTestId("script");
    expect(body()).toEqual({
      type: "custom.hello",
      payload: { message: "Hello from my agent" },
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: "2026-12-01T11:00:00.000Z", // from now, not from the first visit three days ago
    });
    const script = screen.getByTestId("script").textContent;
    expect(script).toContain(`curl -sS -X POST "${window.location.origin}/v1/actions" \\`);
    expect(script).toContain('-H "Authorization: Bearer $LEVYRAIL_API_KEY"');
    expect(script).toMatch(/-H 'Idempotency-Key: "propose-[0-9a-f-]{36}"'/);
    expect(script).not.toMatch(/lr_test_|org_id|client_id|agent_id|user_id/);
    expect(script).not.toContain(USER_A);
  });

  it("keeps one Idempotency-Key for the visit and takes a new one on the next visit", async () => {
    const s = setup();
    const key = () =>
      /"propose-([0-9a-f-]{36})"/.exec(screen.getByTestId("script").textContent)?.[1];
    const view = render(page(s));
    const first = key();
    s.pass(30);
    view.rerender(page(s));
    await waitingShown();
    expect(key()).toBe(first);
    expect(body().expires_at).toBe("2026-12-01T11:00:00.000Z");
    cleanup();
    render(page(s));
    expect(key()).not.toBe(first);
  });

  it("shows the token and result calls with the token from the environment", () => {
    const s = setup();
    render(page(s));
    const script = screen.getByTestId("script-execute").textContent;
    expect(script).toContain("/v1/actions/$ACTION_ID/execution-token");
    expect(script).toContain("/v1/actions/$ACTION_ID/result");
    expect(script).toContain('\\"execution_token\\":\\"$EXECUTION_TOKEN\\"');
    expect(script).toContain('\\"cost\\":{\\"state\\":\\"reported\\",\\"items\\":[]}');
    expect(script.match(/Idempotency-Key: "(token|result)-[0-9a-f-]{36}"/g)).toHaveLength(2);
  });
});

describe("onboarding: the clock and the first action (BETA_SCOPE §1.4)", () => {
  it("stops at the moment the first action appears and links to it", async () => {
    const s = setup();
    render(page(s));
    await waitingShown();
    expect(clock()).toBe(
      "0:00 since you first opened this page. Goal: a first proposed action within 10:00.",
    );
    s.pass(272);
    s.state.actions = [OWN];
    const link = await screen.findByRole("link", { name: "Review and approve it" });
    expect(link.getAttribute("href")).toBe(`/actions/${ACTION_A1}`);
    const done =
      "First action proposed 4:32 after you first opened this page, within the ten-minute goal.";
    expect(clock()).toBe(done);
    const asked = s.polls.length;
    s.pass(600);
    await new Promise((r) => setTimeout(r, 30));
    expect(clock()).toBe(done);
    expect(s.polls).toHaveLength(asked); // nothing more is asked once it is done
  });

  it.each([
    [
      600,
      "First action proposed 10:00 after you first opened this page, within the ten-minute goal.",
    ],
    [601, "First action proposed 10:01 after you first opened this page."],
  ])("at %i seconds the goal is claimed only if it was met", async (seconds, text) => {
    const s = setup();
    render(page(s));
    await waitingShown();
    s.pass(seconds);
    s.state.actions = [OWN];
    await waitFor(() => {
      expect(clock()).toBe(text);
    });
  });

  it("a workspace that already has actions is told so; nothing is timed or claimed", async () => {
    const s = setup();
    s.state.actions = [OWN];
    render(page(s));
    await screen.findByText("This workspace already has actions, so there is nothing to time.");
    expect(screen.queryByRole("link", { name: "Review and approve it" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/ten-minute goal\./);
    const asked = s.polls.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(s.polls).toHaveLength(asked);
  });

  it("the clock starts at the user's first visit, survives a reload, and a stored future time counts as zero", async () => {
    const s = setup();
    render(page(s));
    await waitingShown();
    expect(window.localStorage.getItem(`levyrail.onboarding.started.${USER_A}`)).toBe(START);
    cleanup();
    s.pass(90);
    render(page(s));
    expect(clock()).toMatch(/^1:30 since you first opened/);
    cleanup();
    render(page(s, s.api, "another-user"));
    expect(clock()).toMatch(/^0:00 since you first opened/);
    cleanup();
    window.localStorage.setItem("levyrail.onboarding.started.u3", "2027-01-01T00:00:00Z");
    render(page(s, s.api, "u3"));
    expect(clock()).toMatch(/^0:00 since you first opened/);
  });

  it("polls at its interval with the default clock, and stops when the page is left", async () => {
    const s = setup();
    const view = render(
      <Onboarding api={s.api} userId={USER_A} workspace="Sample workspace" pollMs={40} />,
    );
    await new Promise((r) => setTimeout(r, 1150)); // one clock tick re-renders the page
    expect(s.polls.length).toBeGreaterThan(15);
    expect(s.polls.length).toBeLessThan(32); // about 1150/40; a restart per render would exceed it
    view.unmount();
    const asked = s.polls.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(s.polls).toHaveLength(asked);
  });

  it("when the list is refused (429) it asks less and less often, and recovers", async () => {
    const s = setup();
    s.state.fail = () => new ApiProblem({ status: 429, code: "rate_limited" });
    render(page(s));
    await new Promise((r) => setTimeout(r, 150));
    // 5 ms doubling: 10, 20, 40, 80 … → at most 5 requests in 150 ms, where a fixed 5 ms gives 30.
    expect(s.polls.length).toBeLessThanOrEqual(6);
    expect(clock()).toMatch(/since you first opened/);
    s.state.fail = null;
    await waitingShown();
  });

  it("a tab that is not shown asks nothing, and looks again when it is shown", async () => {
    // Fake timers: the waits are the clock's, not real sleeps (same durations as before).
    vi.useFakeTimers();
    try {
      const s = setup();
      render(page(s));
      await tick(20);
      expect(screen.getByText("Waiting for your first action…")).toBeTruthy();
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      try {
        await tick(30); // a request already sent may still land
        const asked = s.polls.length;
        s.state.actions = [OWN];
        await tick(60);
        expect(s.polls).toHaveLength(asked);
        expect(screen.queryByRole("link", { name: "Review and approve it" })).toBeNull();
      } finally {
        Reflect.deleteProperty(document, "visibilityState");
      }
      await tick(20);
      expect(screen.getByRole("link", { name: "Review and approve it" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
