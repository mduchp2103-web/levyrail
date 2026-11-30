import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { StaleResponse, createApiClient } from "../src/api.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

const SESSION_A = {
  user: { id: "u-a", display_name: "Anna", email: "anna@a.example" },
  org: { id: "org-a", name: "Client A" },
  expires_at: "2026-12-01T08:00:00Z",
  locked: false,
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const unauthorized = () => json(401, { code: "unauthorized" });

type Call = { key: string; csrf: string | undefined };
/** A real client over a scripted server: "METHOD /path" → the answers, in order. */
function server(script: Record<string, (() => Response | Promise<Response>)[]>) {
  const calls: Call[] = [];
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url instanceof Request ? url.url : url.toString()}`;
    calls.push({ key, csrf: (init?.headers as Record<string, string>)["X-CSRF-Token"] });
    const next = script[key]?.shift();
    return next ? Promise.resolve(next()) : Promise.reject(new TypeError("network"));
  };
  // What the shell itself sends; the screens it shows make their own requests.
  const auth = () => calls.filter((c) => /\/v1\/(session|auth\/)/.test(c.key));
  return { auth, calls, client: createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf-a") };
}
const noHumanCheck = () => Promise.reject(new Error("not used"));

describe("app shell: the session comes from the API (ADR-005 §2.3)", () => {
  it("asks GET /v1/session on load and shows the user and the org", async () => {
    const { client, auth } = server({ "GET /v1/session": [() => json(200, SESSION_A)] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    await screen.findByText("Signed in as anna@a.example · Client A");
    expect(auth().map((c) => c.key)).toEqual(["GET /v1/session"]);
  });

  it("no session (401) shows the sign-in form and nothing of the dashboard", async () => {
    const { client } = server({ "GET /v1/session": [unauthorized] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByLabelText("E-mail");
    expect(screen.queryByText(/Signed in as/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("an answer that is not a session does not sign in", async () => {
    const { client } = server({ "GET /v1/session": [() => json(200, { user: {}, org: null })] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("Could not reach Levyrail.");
    expect(screen.queryByText(/Signed in as/)).toBeNull();
  });

  it("an unreachable API is an error with a retry, not a signed-out state", async () => {
    const { client, auth } = server({ "GET /v1/session": [] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("Could not reach Levyrail.");
    expect(screen.queryByLabelText("E-mail")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(auth()).toHaveLength(2);
    });
  });

  it("sign out sends DELETE /v1/session with the CSRF token, then shows the sign-in form", async () => {
    const { client, auth } = server({
      "GET /v1/session": [() => json(200, SESSION_A)],
      "DELETE /v1/session": [() => new Response(null, { status: 204 })],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await screen.findByLabelText("E-mail");
    expect(auth()[1]).toEqual({ key: "DELETE /v1/session", csrf: "csrf-a" });
    expect(screen.queryByText(/Client A/)).toBeNull();
  });

  it("a sign-out the server did not confirm keeps the session and says so", async () => {
    const { client } = server({ "GET /v1/session": [() => json(200, SESSION_A)] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await screen.findByText("Could not sign out. You are still signed in.");
    expect(screen.getByText(/Signed in as anna@a.example/)).toBeTruthy();
  });

  it("a session that already ended (401 on sign-out) is signed out", async () => {
    const { client } = server({
      "GET /v1/session": [() => json(200, SESSION_A)],
      "DELETE /v1/session": [unauthorized],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await screen.findByLabelText("E-mail");
  });

  it("the callback page signs in without asking for a session first, then opens the dashboard", async () => {
    window.history.replaceState(null, "", "/auth/callback#token=tok-1");
    const { client, auth } = server({
      "POST /v1/auth/magic-link/verify": [() => json(200, { ...SESSION_A, csrf_token: "c" })],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Client A");
    expect(auth().map((c) => c.key)).toEqual(["POST /v1/auth/magic-link/verify"]);
    expect(window.location.pathname).toBe("/");
    expect(window.location.hash).toBe("");
  });

  it("an unknown path says so and links back; the link does not reload the page", async () => {
    window.history.replaceState(null, "", "/nowhere");
    const { client, auth } = server({ "GET /v1/session": [() => json(200, SESSION_A)] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    fireEvent.click(await screen.findByRole("link", { name: "Back to approvals" }));
    await screen.findByRole("heading", { name: "Approvals" });
    expect(window.location.pathname).toBe("/");
    expect(auth()).toHaveLength(1);
  });
});

describe("app shell: the session can change outside this tab (ADR-002, independent review C1–C5)", () => {
  const SESSION_B = {
    user: { id: "u-b", display_name: "Ben", email: "ben@b.example" },
    org: { id: "org-b", name: "Client B" },
    expires_at: "2026-12-01T08:00:00Z",
    locked: false,
  };
  const focus = () => {
    window.dispatchEvent(new Event("focus"));
  };

  it("on focus, another user's session replaces the screen and discards answers issued before", async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<Response>((resolve) => {
      release = () => {
        resolve(json(200, { of: "tenant A" }));
      };
    });
    const { client } = server({
      "GET /v1/session": [() => json(200, SESSION_A), () => json(200, SESSION_B)],
      "GET /v1/slow": [() => slow],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Client A");
    const issuedUnderA = client.request("GET", "/v1/slow");
    focus();
    await screen.findByText("Signed in as ben@b.example · Client B");
    expect(screen.queryByText(/Client A/)).toBeNull();
    release();
    await expect(issuedUnderA).rejects.toBeInstanceOf(StaleResponse);
  });

  it("the same session on focus changes nothing; an unreachable API keeps the screen", async () => {
    const { client, auth } = server({
      "GET /v1/session": [() => json(200, SESSION_A), () => json(200, SESSION_A)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Client A");
    const screens = document.querySelector("main");
    const kept = client.request("GET", "/v1/session").catch((e: unknown) => e);
    focus();
    focus(); // the third answer is a network failure
    await waitFor(() => {
      expect(auth()).toHaveLength(4);
    });
    expect(await kept).not.toBeInstanceOf(StaleResponse);
    expect(screen.getByText("Signed in as anna@a.example · Client A")).toBeTruthy();
    expect(document.querySelector("main")).toBe(screens); // the screens were not remounted
  });

  it("a sign-out announced by another tab ends the session here", async () => {
    const { client } = server({ "GET /v1/session": [() => json(200, SESSION_A), unauthorized] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Client A");
    const otherTab = new BroadcastChannel("levyrail-session");
    otherTab.postMessage("changed");
    await screen.findByLabelText("E-mail");
    otherTab.close();
  });

  it("this tab announces its own sign-out to the other tabs, and does not ask again itself", async () => {
    const otherTab = new BroadcastChannel("levyrail-session");
    const heard = new Promise((resolve) => {
      otherTab.addEventListener("message", resolve, { once: true });
    });
    const { client, auth } = server({
      "GET /v1/session": [() => json(200, SESSION_A)],
      "DELETE /v1/session": [() => new Response(null, { status: 204 })],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await heard;
    otherTab.close();
    await screen.findByLabelText("E-mail");
    expect(auth().map((c) => c.key)).toEqual(["GET /v1/session", "DELETE /v1/session"]);
  });

  it.each([
    ["403 account_locked", () => json(403, { code: "account_locked" })],
    ["a session marked locked", () => json(200, { ...SESSION_A, locked: true })],
  ])("a locked account (%s) says so, with no dashboard and no retry", async (_, answer) => {
    const { client } = server({ "GET /v1/session": [answer] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This account is locked. Contact support.",
    );
    expect(screen.queryByText(/Signed in as/)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("sign-in through the callback leaves no history entry for the used link", async () => {
    window.history.pushState(null, "", "/auth/callback#token=tok-1");
    const entries = window.history.length;
    const { client } = server({
      "POST /v1/auth/magic-link/verify": [() => json(200, SESSION_A)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Client A");
    expect(window.history.length).toBe(entries);
    expect(window.location.pathname).toBe("/");
  });

  it("the callback path without a token asks the API instead of assuming signed out", async () => {
    window.history.replaceState(null, "", "/auth/callback");
    const { client, auth } = server({ "GET /v1/session": [() => json(200, SESSION_A)] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Client A");
    expect(auth().map((c) => c.key)).toEqual(["GET /v1/session"]);
  });
});

describe("tenant switch during a pending fetch (spec LEV-005 §3.4, ADR-002)", () => {
  const SESSION_B = {
    user: { id: "u-b", display_name: "Ben", email: "ben@b.example" },
    org: { id: "org-b", name: "Client B" },
    expires_at: "2026-12-01T08:00:00Z",
    locked: false,
  };
  const page = (id: string, site: string, next: string | null) =>
    json(200, {
      data: [
        {
          action_id: id,
          workflow_id: "w",
          type: "cms.publish_post",
          site_id: site,
          post_id: "1",
          status: {
            authorization: "PENDING",
            execution: "NOT_STARTED",
            verification: "NOT_CHECKED",
          },
          snapshot_hash: "a".repeat(64),
          expires_at: "2026-12-24T00:00:00Z",
          closed_at: null,
        },
      ],
      next_cursor: next,
    });
  const LIST = "GET /v1/actions?authorization_status=PENDING&limit=25";

  it("tenant A's rows leave the screen and A's late answer is discarded, never shown under tenant B", async () => {
    let release: () => void = () => undefined;
    const slowA = new Promise<Response>((resolve) => {
      release = () => {
        resolve(page("action-a2", "site-a2", null));
      };
    });
    const { client } = server({
      "GET /v1/session": [() => json(200, SESSION_A), () => json(200, SESSION_B)],
      [LIST]: [() => page("action-a1", "site-a1", "c1"), () => page("action-b1", "site-b1", null)],
      [`${LIST}&cursor=c1`]: [() => slowA],
    });
    const outcomes: unknown[] = [];
    const recording = {
      resetScope: () => {
        client.resetScope();
      },
      request: <T,>(method: string, path: string, body?: unknown) => {
        const answer = client.request<T>(method, path, body);
        if (path.endsWith("cursor=c1")) answer.catch((e: unknown) => outcomes.push(e));
        return answer;
      },
    };
    render(<App client={recording} humanCheck={noHumanCheck} />);
    await screen.findByText("site-a1", { selector: "td" });
    fireEvent.click(screen.getByRole("button", { name: "Load more" })); // pending under tenant A
    window.dispatchEvent(new Event("focus")); // the session is now tenant B's
    await screen.findByText("site-b1", { selector: "td" });
    expect(screen.getByText("Signed in as ben@b.example · Client B")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain("site-a1");
    release();
    await waitFor(() => {
      expect(outcomes).toHaveLength(1);
    });
    expect(outcomes[0]).toBeInstanceOf(StaleResponse);
    expect(document.body.innerHTML).not.toMatch(/site-a|action-a|Client A/);
    expect(screen.getAllByRole("row")).toHaveLength(2);
  });

  it("a direct link to an action asks the API for that id; a 404 is shown as not found", async () => {
    window.history.replaceState(null, "", "/actions/id%20of%2Fb");
    const notFound = () => json(404, { code: "not_found" });
    const { client, calls } = server({
      "GET /v1/session": [() => json(200, SESSION_A)],
      "GET /v1/actions/id%20of%2Fb": [notFound],
      "GET /v1/actions/id%20of%2Fb/receipt": [notFound],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText(/^Not found\./);
    expect(calls.map((c) => c.key).sort()).toEqual([
      "GET /v1/actions/id%20of%2Fb",
      "GET /v1/actions/id%20of%2Fb/receipt",
      "GET /v1/session",
    ]);
    expect(screen.getByText(/Signed in as anna@a.example/)).toBeTruthy();
  });

  it("a path that is not a valid id is a page not found, with no request for it", async () => {
    window.history.replaceState(null, "", "/actions/%E0%A4%A");
    const { client, calls } = server({ "GET /v1/session": [() => json(200, SESSION_A)] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText(/Page not found/);
    expect(calls.map((c) => c.key)).toEqual(["GET /v1/session"]);
  });
});
