import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import { readSteps, type OnboardingSteps } from "../src/onboarding.js";
import { type SetupApi, SetupChecklist } from "../src/SetupChecklist.js";
import { navigate } from "../src/router.js";

/**
 * The checklist reads `GET /v1/onboarding` (spec §4.17) for the signed-in org; a `404` (an API from
 * before the route) falls back to the earlier reads (option A); any other failure ticks nothing.
 * Two orgs: A has done nothing yet, B every step.
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/approvals");
});

const NONE: OnboardingSteps = {
  agent_key: false,
  agent_called: false,
  sandbox_action: false,
  person_decided: false,
  chat_connected: false,
  policy_published: false,
};
const ALL: OnboardingSteps = {
  agent_key: true,
  agent_called: true,
  sandbox_action: true,
  person_decided: true,
  chat_connected: true,
  policy_published: true,
};
const ORG_A = "00000000-0000-4000-8000-0000000000a1";
const ORG_B = "00000000-0000-4000-8000-0000000000b1";

/** Each read answers for the org signed in when it is asked; `asked` records which reads ran. */
function twoOrgs(onboarding: (org: string) => Promise<OnboardingSteps>) {
  let org = ORG_A;
  const asked: string[] = [];
  const api: SetupApi = {
    getOnboarding: () => {
      asked.push(`${org}:onboarding`);
      return onboarding(org);
    },
    listApiKeys: () => {
      asked.push(`${org}:keys`);
      return Promise.resolve({ data: [], next_cursor: null });
    },
    listChatIdentities: () => {
      asked.push(`${org}:chat`);
      return Promise.resolve({ identities: [] });
    },
    getPolicy: () => {
      asked.push(`${org}:policy`);
      return Promise.resolve(
        org === ORG_B
          ? {
              version: 2,
              document_hash: "sha256:" + "b".repeat(64),
              created_at: "2026-12-01T09:00:00Z",
              document: { version: 1, rules: [], default_effect: "REQUIRE_APPROVAL" } as never,
            }
          : { version: null },
      );
    },
  };
  return {
    api,
    asked,
    signInAs: (id: string) => {
      org = id;
    },
  };
}

const state = (step: string) => screen.getByTestId(`setup-${step}`).getAttribute("data-state");
const progress = () => screen.getByTestId("setup-progress").textContent;
const STEPS = ["key", "action", "decide", "chat", "policy"] as const;

describe("setup checklist from GET /v1/onboarding", () => {
  it("ticks every step, a person's decision included, from the route alone, for two orgs", async () => {
    const orgs = twoOrgs((org) => Promise.resolve(org === ORG_B ? ALL : NONE));
    orgs.signInAs(ORG_A);
    const { unmount } = render(
      <SetupChecklist api={orgs.api} actionSeen={false} keyMade={false} />,
    );
    await waitFor(() => {
      expect(progress()).toBe("0 of 5 checked steps done.");
    });
    for (const step of STEPS) expect(state(step)).toBe("todo");
    unmount();

    orgs.signInAs(ORG_B);
    render(<SetupChecklist api={{ ...orgs.api }} actionSeen={false} keyMade={false} />);
    await waitFor(() => {
      expect(progress()).toBe("5 of 5 checked steps done.");
    });
    for (const step of STEPS) expect(state(step)).toBe("done");
    // One read per visit, and none of the fallback reads.
    expect(orgs.asked).toEqual([`${ORG_A}:onboarding`, `${ORG_B}:onboarding`]);
  });

  it("a 404 falls back to the org's own reads, with the decision step not tracked", async () => {
    const orgs = twoOrgs(() => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })));
    orgs.signInAs(ORG_B);
    render(<SetupChecklist api={orgs.api} actionSeen={true} keyMade={false} />);
    await waitFor(() => {
      expect(progress()).toBe("2 of 4 checked steps done.");
    });
    expect(state("key")).toBe("todo");
    expect(state("action")).toBe("done");
    expect(state("decide")).toBe("manual");
    expect(state("chat")).toBe("todo");
    expect(state("policy")).toBe("done");
    expect([...orgs.asked].sort()).toEqual(
      [`${ORG_B}:chat`, `${ORG_B}:keys`, `${ORG_B}:onboarding`, `${ORG_B}:policy`].sort(),
    );
  });

  it.each([
    ["a 500", new ApiProblem({ status: 500, code: "unknown" })],
    ["a 403", new ApiProblem({ status: 403, code: "account_locked" })],
    ["no answer", new TypeError("network")],
  ])("%s ticks nothing and asks nothing else", async (_name, failure) => {
    const orgs = twoOrgs(() => Promise.reject(failure));
    render(<SetupChecklist api={orgs.api} actionSeen={false} keyMade={false} />);
    await waitFor(() => {
      expect(progress()).toBe("0 of 5 checked steps done.");
    });
    for (const step of STEPS) expect(state(step)).toBe("unknown");
    expect(orgs.asked).toEqual([`${ORG_A}:onboarding`]);
  });

  it("the page's own knowledge still ticks: a key just made, an action just seen", async () => {
    const orgs = twoOrgs(() => Promise.resolve(NONE));
    render(<SetupChecklist api={orgs.api} actionSeen={true} keyMade={true} />);
    await waitFor(() => {
      expect(progress()).toBe("2 of 5 checked steps done.");
    });
    expect(state("key")).toBe("done");
    expect(state("action")).toBe("done");
    expect(state("decide")).toBe("todo");
  });

  it("an answer seen after the org changed is not shown", async () => {
    let answerA: (steps: OnboardingSteps) => void = () => undefined;
    const orgs = twoOrgs((org) =>
      org === ORG_A
        ? new Promise<OnboardingSteps>((resolve) => (answerA = resolve))
        : Promise.resolve(NONE),
    );
    const { rerender } = render(
      <SetupChecklist api={orgs.api} actionSeen={false} keyMade={false} />,
    );
    orgs.signInAs(ORG_B);
    rerender(<SetupChecklist api={{ ...orgs.api }} actionSeen={false} keyMade={false} />);
    await waitFor(() => {
      expect(progress()).toBe("0 of 5 checked steps done.");
    });
    await act(async () => {
      answerA(ALL);
      await Promise.resolve();
    });
    expect(progress()).toBe("0 of 5 checked steps done.");
  });
});

describe("reading the onboarding answer", () => {
  it("keeps the six known steps and ignores a step it does not know", () => {
    expect(readSteps({ steps: { ...ALL, a_later_step: true } })).toEqual(ALL);
  });

  it.each([
    ["no steps", {}],
    ["a step missing", { steps: { ...ALL, person_decided: undefined } }],
    ["a step not a boolean", { steps: { ...ALL, agent_key: "true" } }],
    ["not an object", null],
  ])("%s is unreadable", (_name, answer) => {
    expect(() => readSteps(answer)).toThrow(ApiProblem);
    try {
      readSteps(answer);
    } catch (err) {
      expect((err as ApiProblem).problem).toEqual({ status: 200, code: "invalid_response" });
    }
  });
});

describe("the dashboard's Get started page", () => {
  const SESSIONS = {
    a: {
      user: {
        id: "00000000-0000-4000-8000-0000000000aa",
        display_name: "Ann",
        email: "a@a.example",
      },
      org: { id: ORG_A, name: "Workspace A" },
      expires_at: "2030-01-01T00:00:00Z",
    },
    b: {
      user: {
        id: "00000000-0000-4000-8000-0000000000bb",
        display_name: "Bo",
        email: "b@b.example",
      },
      org: { id: ORG_B, name: "Workspace B" },
      expires_at: "2030-01-01T00:00:00Z",
    },
  } as const;
  const json = (body: unknown) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

  it.each(["a", "b"] as const)(
    "workspace %s: the checklist shows the route's answer for the session's org",
    async (account) => {
      window.localStorage.clear();
      const paths: string[] = [];
      const client = createApiClient(
        (url, init) => {
          const path = new URL(url instanceof Request ? url.url : url, "http://x").pathname;
          paths.push(`${init?.method ?? "GET"} ${path}`);
          if (path === "/v1/session") return json(SESSIONS[account]);
          if (path === "/v1/onboarding") return json({ steps: account === "b" ? ALL : NONE });
          return new Promise<Response>(() => undefined);
        },
        () => "__Host-levyrail_csrf=csrf",
      );
      render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
      await screen.findByRole("heading", { level: 1, name: "Approvals" });
      act(() => {
        navigate("/start");
      });
      await waitFor(() => {
        expect(progress()).toBe(
          account === "b" ? "5 of 5 checked steps done." : "0 of 5 checked steps done.",
        );
      });
      expect(state("decide")).toBe(account === "b" ? "done" : "todo");
      // No request names an org: the route takes it from the session.
      expect(paths).toContain("GET /v1/onboarding");
      expect(paths.filter((p) => p.includes(ORG_A) || p.includes(ORG_B))).toEqual([]);
    },
  );
});
