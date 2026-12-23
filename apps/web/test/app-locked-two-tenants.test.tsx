import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import {
  action,
  ACTION_A1,
  ACTION_B1,
  HASH_A,
  HASH_B,
  ORG_A,
  ORG_B,
  SITE_A,
  SITE_B,
} from "./fixtures.js";

// Hard rule 16: two tenants. Org A has rows on screen and is then locked from another screen; none
// of its data may stay on the page, and the next sign-in (org B) must show nothing of A.

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/approvals");
});

const session = (orgId: string, name: string, email: string) => ({
  user: { id: `u-${orgId}`, display_name: name, email },
  org: { id: orgId, name: `Client ${name}` },
  expires_at: "2026-12-01T08:00:00Z",
  locked: false,
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const noHumanCheck = () => Promise.reject(new Error("not used"));
const LOCKED_TEXT = "This account is locked. Contact support.";

function serverOf(answers: Record<string, () => Response>) {
  const fetchImpl = (url: RequestInfo | URL) => {
    const path = (url instanceof Request ? url.url : url.toString()).split("?")[0] ?? "";
    const answer = answers[path];
    return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError("network"));
  };
  return createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf");
}

describe("app shell: a lock while org A's rows are shown", () => {
  it("drops every row of org A, and org B signing in afterwards sees none of them", async () => {
    // Org A: the queue lists its action; the usage screen then answers 403 account_locked.
    const orgA = serverOf({
      "/v1/session": () => json(200, session(ORG_A, "Anna", "anna@a.example")),
      "/v1/actions": () =>
        json(200, { data: [action(ACTION_A1, SITE_A, HASH_A).status], next_cursor: null }),
      "/v1/usage": () => json(403, { code: "account_locked" }),
      // The top bar's first read (IA v2 Pause all agents) is answered; the usage screen's is not.
      "/v1/kill-switch": ((n) => () =>
        n++ === 0
          ? json(200, {
              org: { state: "off", since: null },
              api_keys: [],
              global: { state: "off" },
            })
          : json(403, { code: "account_locked" }))(0),
    });
    render(<App client={orgA} humanCheck={noHumanCheck} />);
    await screen.findByText(SITE_A, { selector: "td" });
    expect(document.body.innerHTML).toContain(ACTION_A1);

    fireEvent.click(screen.getByRole("link", { name: "Usage and kill switch" }));
    expect((await screen.findByRole("alert")).textContent).toBe(LOCKED_TEXT);
    for (const ofA of [SITE_A, ACTION_A1, "anna@a.example", "Client Anna"])
      expect(document.body.innerHTML).not.toContain(ofA);
    cleanup();

    // Org B on a fresh load: only its own rows, nothing of A.
    const orgB = serverOf({
      "/v1/session": () => json(200, session(ORG_B, "Boris", "boris@b.example")),
      "/v1/actions": () =>
        json(200, { data: [action(ACTION_B1, SITE_B, HASH_B).status], next_cursor: null }),
    });
    window.history.replaceState(null, "", "/approvals");
    render(<App client={orgB} humanCheck={noHumanCheck} />);
    await screen.findByText(SITE_B, { selector: "td" });
    for (const ofA of [SITE_A, ACTION_A1, "anna@a.example", "Client Anna", LOCKED_TEXT])
      expect(document.body.innerHTML).not.toContain(ofA);
  });
});
