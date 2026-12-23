// C4's condition on rule 9 OK 7989775546: a locked org whose top-bar kill switch read is refused
// (403 account_locked) sees no "Pause all agents" button and no paused banner, and the usage
// screen's lock message is unchanged. Two orgs: each one's lock is its own.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { usePauseAll } from "../src/PauseAll.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

afterEach(cleanup);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const LOCKED_TEXT = "This account is locked. Contact support.";

function serverOf(answers: Record<string, () => Response>) {
  const asked: string[] = [];
  const fetchImpl = (url: RequestInfo | URL) => {
    const path = (url instanceof Request ? url.url : url.toString()).split("?")[0] ?? "";
    asked.push(path);
    const answer = answers[path];
    return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError("network"));
  };
  return { asked, client: createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf") };
}

describe.each([
  ["A", ORG_A, "anna@a.example"],
  ["B", ORG_B, "ben@b.example"],
] as const)("org %s is locked", (_, org, email) => {
  it("the usage screen shows the lock message, and the top bar offers no pause and no banner", async () => {
    window.history.replaceState(null, "", "/settings/general");
    const { asked, client } = serverOf({
      "/v1/session": () =>
        json(200, {
          user: { id: `u-${org}`, display_name: email, email },
          org: { id: org, name: `Client ${email}` },
          expires_at: "2099-12-01T08:00:00Z",
          locked: false,
        }),
      "/v1/usage": () => json(403, { code: "account_locked" }),
      "/v1/kill-switch": () => json(403, { code: "account_locked" }),
      "/v1/api-keys": () => json(403, { code: "account_locked" }),
    });
    render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
    expect((await screen.findByRole("alert")).textContent).toBe(LOCKED_TEXT);
    await waitFor(() => {
      expect(asked.filter((p) => p === "/v1/kill-switch").length).toBeGreaterThan(0);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Pause all agents" })).toBeNull();
    });
    expect(screen.queryByRole("button", { name: "Resume agents" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/All agents are paused/);
  });
});

describe("usePauseAll on its own", () => {
  function Harness({ refuse }: { refuse: Error }) {
    const fake = createFakeAccountApi([
      {
        orgId: ORG_A,
        user: { id: USER_A, display_name: "A" },
        keys: [],
        dailyLimit: 1,
        usedToday: 0,
      },
      {
        orgId: ORG_B,
        user: { id: USER_B, display_name: "B" },
        keys: [],
        dailyLimit: 1,
        usedToday: 0,
      },
    ]);
    fake.signInAs(ORG_A);
    const { button, banner } = usePauseAll(
      { ...fake, getKillSwitch: () => Promise.reject(refuse) },
      "/overview",
      "a",
    );
    return (
      <>
        <span>shown</span>
        {button}
        {banner}
      </>
    );
  }

  it("a definite refusal of the read (403 forbidden) hides the button too", async () => {
    render(<Harness refuse={new ApiProblem({ status: 403, code: "forbidden" })} />);
    await screen.findByText("shown");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Pause all agents" })).toBeNull();
    });
  });
});
