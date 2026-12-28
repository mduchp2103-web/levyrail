import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { StaleResponse, createApiClient } from "../src/api.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/approvals");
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
/** The top bar's read of the org's kill switch (IA v2 Pause all agents), on every signed-in page. */
const KILL_SWITCH = "GET /v1/kill-switch";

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

  it("the callback page, with no live session, signs in and opens the dashboard", async () => {
    window.history.replaceState(null, "", "/auth/callback#token=tok-1");
    const { client, auth } = server({
      "GET /v1/session": [unauthorized],
      "POST /v1/auth/magic-link/verify": [() => json(200, { ...SESSION_A, csrf_token: "c" })],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Client A");
    expect(auth().map((c) => c.key)).toEqual([
      "GET /v1/session",
      "POST /v1/auth/magic-link/verify",
    ]);
    expect(window.location.pathname).toBe("/overview");
    expect(window.location.hash).toBe("");
  });

  it("an unknown path says so and links back; the link does not reload the page", async () => {
    window.history.replaceState(null, "", "/nowhere");
    const { client, auth } = server({ "GET /v1/session": [() => json(200, SESSION_A)] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    fireEvent.click(await screen.findByRole("link", { name: "Back to approvals" }));
    await screen.findByRole("heading", { name: "Approvals" });
    expect(window.location.pathname).toBe("/approvals");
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
    // The sign-in screen's read of the provider buttons (ADR-011 §2.6) is not a session request.
    expect(
      auth()
        .map((c) => c.key)
        .filter((k) => k !== "GET /v1/auth/providers"),
    ).toEqual(["GET /v1/session", "DELETE /v1/session"]);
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
      "GET /v1/session": [unauthorized],
      "POST /v1/auth/magic-link/verify": [() => json(200, SESSION_A)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Client A");
    expect(window.history.length).toBe(entries);
    expect(window.location.pathname).toBe("/overview");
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

  /** A session answer the test releases by hand: the check is "in flight" until then. */
  function slowSession(session: unknown) {
    let release: () => void = () => undefined;
    const answer = new Promise<Response>((resolve) => {
      release = () => {
        resolve(json(200, session));
      };
    });
    return {
      answer: () => answer,
      release: () => {
        release();
      },
    };
  }
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("while the session is re-checked, rows of the cookie's new tenant never appear under the old name (C6 on #319)", async () => {
    // The cookie became tenant B's in another tab. This tab gets the focus back and the user
    // clicks "Load more" before the session answer arrives; the server would answer B's rows.
    const check = slowSession(SESSION_B);
    const { client, calls } = server({
      "GET /v1/session": [() => json(200, SESSION_A), check.answer],
      [LIST]: [() => page("action-a1", "site-a1", "c1"), () => page("action-b1", "site-b1", null)],
      [`${LIST}&cursor=c1`]: [() => page("action-b9", "site-b9", null)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("site-a1", { selector: "td" });
    window.dispatchEvent(new Event("focus"));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await settle();
    expect(screen.getByText("Signed in as anna@a.example · Client A")).toBeTruthy();
    expect(document.body.innerHTML).not.toMatch(/site-b|action-b/);
    expect(calls.map((c) => c.key)).not.toContain(`${LIST}&cursor=c1`); // held, not sent
    check.release();
    await screen.findByText("site-b1", { selector: "td" });
    expect(screen.getByText("Signed in as ben@b.example · Client B")).toBeTruthy();
    expect(document.body.innerHTML).not.toMatch(/site-a|action-a|Client A|site-b9/);
  });

  it("an answer already on its way when the re-check starts is held, then discarded if the session changed", async () => {
    const check = slowSession(SESSION_B);
    let arrive: () => void = () => undefined;
    const onItsWay = new Promise<Response>((resolve) => {
      arrive = () => {
        resolve(page("action-b9", "site-b9", null));
      };
    });
    const { client } = server({
      "GET /v1/session": [() => json(200, SESSION_A), check.answer],
      [LIST]: [() => page("action-a1", "site-a1", "c1"), () => page("action-b1", "site-b1", null)],
      [`${LIST}&cursor=c1`]: [() => onItsWay],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("site-a1", { selector: "td" });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await settle();
    window.dispatchEvent(new Event("focus"));
    arrive();
    await settle();
    expect(document.body.innerHTML).not.toMatch(/site-b|action-b/);
    check.release();
    await screen.findByText("site-b1", { selector: "td" });
    expect(document.body.innerHTML).not.toContain("site-b9");
  });

  it("the same session after the re-check: the held request is sent and nothing is lost", async () => {
    const check = slowSession(SESSION_A);
    const { client } = server({
      "GET /v1/session": [() => json(200, SESSION_A), check.answer],
      [LIST]: [() => page("action-a1", "site-a1", "c1")],
      [`${LIST}&cursor=c1`]: [() => page("action-a2", "site-a2", null)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("site-a1", { selector: "td" });
    window.dispatchEvent(new Event("focus"));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await settle();
    expect(screen.queryByText("site-a2", { selector: "td" })).toBeNull();
    check.release();
    await screen.findByText("site-a2", { selector: "td" });
    expect(screen.getByText("site-a1", { selector: "td" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a change announced while the tab is hidden is remembered: the next request asks the session first", async () => {
    const { client, calls } = server({
      "GET /v1/session": [() => json(200, SESSION_A), () => json(200, SESSION_B)],
      [LIST]: [() => page("action-a1", "site-a1", "c1"), () => page("action-b1", "site-b1", null)],
      [`${LIST}&cursor=c1`]: [() => page("action-b9", "site-b9", null)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("site-a1", { selector: "td" });
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    try {
      const otherTab = new BroadcastChannel("levyrail-session");
      otherTab.postMessage("changed");
      await settle();
      otherTab.close();
      expect(calls.filter((c) => c.key === "GET /v1/session")).toHaveLength(1); // not asked while hidden
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
      await screen.findByText("site-b1", { selector: "td" });
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
    expect(screen.getByText("Signed in as ben@b.example · Client B")).toBeTruthy();
    expect(document.body.innerHTML).not.toMatch(/site-a|site-b9/);
    expect(calls.map((c) => c.key)).not.toContain(`${LIST}&cursor=c1`);
  });

  it("a re-check that gets no answer lets nothing through", async () => {
    const { client, calls } = server({
      "GET /v1/session": [() => json(200, SESSION_A)], // the focus check finds no answer scripted
      [LIST]: [() => page("action-a1", "site-a1", "c1")],
      [`${LIST}&cursor=c1`]: [() => page("action-b9", "site-b9", null)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("site-a1", { selector: "td" });
    window.dispatchEvent(new Event("focus"));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText(/Could not load the actions/);
    expect(document.body.innerHTML).not.toMatch(/site-b|action-b/);
    expect(calls.map((c) => c.key)).not.toContain(`${LIST}&cursor=c1`);
  });

  it("a change announced while the first session answer is on its way is not dropped (second review)", async () => {
    // The tab loads with A's cookie; before the answer, another tab signs in as B and says so.
    const first = slowSession(SESSION_A);
    const { client, calls } = server({
      "GET /v1/session": [first.answer, () => json(200, SESSION_B)],
      [LIST]: [() => page("action-b1", "site-b1", null)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    const otherTab = new BroadcastChannel("levyrail-session");
    otherTab.postMessage("changed");
    await settle();
    otherTab.close();
    first.release();
    await screen.findByText("site-b1", { selector: "td" });
    expect(screen.getByText("Signed in as ben@b.example · Client B")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain("Client A");
    // The session was asked again before the list, and before the top bar's kill switch read.
    await waitFor(() => {
      expect(calls.map((c) => c.key)).toContain(KILL_SWITCH);
    });
    const keys = calls.map((c) => c.key);
    expect(keys.filter((k) => k !== KILL_SWITCH)).toEqual([
      "GET /v1/session",
      "GET /v1/session",
      LIST,
    ]);
    expect(keys.indexOf(KILL_SWITCH)).toBeGreaterThan(keys.lastIndexOf("GET /v1/session"));
  });

  it("'changing' from a tab that is about to sign in makes the next request ask the session first", async () => {
    const { client, calls } = server({
      "GET /v1/session": [() => json(200, SESSION_A), () => json(200, SESSION_B)],
      [LIST]: [() => page("action-a1", "site-a1", "c1"), () => page("action-b1", "site-b1", null)],
      [`${LIST}&cursor=c1`]: [() => page("action-b9", "site-b9", null)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("site-a1", { selector: "td" });
    const otherTab = new BroadcastChannel("levyrail-session");
    otherTab.postMessage("changing");
    await settle();
    otherTab.close();
    expect(calls.filter((c) => c.key === "GET /v1/session")).toHaveLength(1); // nothing asked yet
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("site-b1", { selector: "td" });
    expect(document.body.innerHTML).not.toMatch(/site-a|site-b9/);
  });

  it("the same user id in another org is another session", async () => {
    const otherOrg = { ...SESSION_A, org: { id: "org-z", name: "Client Z" } };
    const { client } = server({
      "GET /v1/session": [() => json(200, SESSION_A), () => json(200, otherOrg)],
      [LIST]: [() => page("action-a1", "site-a1", null), () => page("action-z1", "site-z1", null)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("site-a1", { selector: "td" });
    window.dispatchEvent(new Event("focus"));
    await screen.findByText("site-z1", { selector: "td" });
    expect(screen.getByText("Signed in as anna@a.example · Client Z")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain("site-a1");
  });

  it("a re-check answered by something that is not a session lets nothing through", async () => {
    const { client, calls } = server({
      "GET /v1/session": [() => json(200, SESSION_A), () => json(200, { maintenance: true })],
      [LIST]: [() => page("action-a1", "site-a1", "c1")],
      [`${LIST}&cursor=c1`]: [() => page("action-b9", "site-b9", null)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("site-a1", { selector: "td" });
    window.dispatchEvent(new Event("focus"));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText(/Could not load the actions/);
    expect(calls.map((c) => c.key)).not.toContain(`${LIST}&cursor=c1`);
    expect(document.body.innerHTML).not.toContain("site-b9");
  });

  it("after a re-check without an answer, the next request asks the session again before it is sent", async () => {
    const { client, calls } = server({
      // load: A · focus: no answer scripted yet (network failure) · asked again on "Try again": B
      "GET /v1/session": [() => json(200, SESSION_A)],
      [LIST]: [() => page("action-a1", "site-a1", "c1"), () => page("action-b1", "site-b1", null)],
      [`${LIST}&cursor=c1`]: [() => page("action-b9", "site-b9", null)],
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText("site-a1", { selector: "td" });
    window.dispatchEvent(new Event("focus"));
    await settle();
    const asked = () => calls.filter((c) => c.key === "GET /v1/session").length;
    expect(asked()).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText(/Could not load the actions/);
    expect(asked()).toBe(3); // the request did not go out on trust: it asked first
    expect(calls.map((c) => c.key)).not.toContain(`${LIST}&cursor=c1`);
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
    await waitFor(() => {
      expect(calls.map((c) => c.key)).toContain(KILL_SWITCH);
    });
    expect(calls.map((c) => c.key).sort()).toEqual([
      "GET /v1/actions/id%20of%2Fb",
      "GET /v1/actions/id%20of%2Fb/receipt",
      KILL_SWITCH,
      "GET /v1/session",
    ]);
    expect(screen.getByText(/Signed in as anna@a.example/)).toBeTruthy();
  });

  it("a path that is not a valid id is a page not found, with no request for it", async () => {
    window.history.replaceState(null, "", "/actions/%E0%A4%A");
    const { client, calls } = server({ "GET /v1/session": [() => json(200, SESSION_A)] });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText(/Page not found/);
    await waitFor(() => {
      expect(calls.map((c) => c.key)).toContain(KILL_SWITCH);
    });
    expect(calls.map((c) => c.key)).toEqual(["GET /v1/session", KILL_SWITCH]);
  });
});
