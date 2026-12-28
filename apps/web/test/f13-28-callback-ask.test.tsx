// F13-28 (should-fix; the page's part): a sign-in link replaced a live session with the account it
// was sent for, so a link sent by someone else signed the opener into their account. When a session
// cookie is there, the callback asks the session first. If one answers, it names that address and
// posts the token only after "Sign in with the link"; "Stay signed in" keeps the session and never
// posts it. Only no cookie or a 401 signs in at once, as before; any other failed check asks too,
// without an address (C14). Two workspaces, each with its own signed-in address.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { Callback, type SignedIn } from "../src/Callback.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/auth/callback#token=tok-x");
});

const session = (email: string, org: string): SignedIn => ({
  user: { id: `u-${org}`, display_name: null, email },
  org: { id: `o-${org}`, name: `Client ${org}` },
  expires_at: "2027-01-01T00:00:00Z",
});
const LINKED = session("sender@other.example", "x");

function apiWith(live: SignedIn | ApiProblem | null) {
  const calls: string[] = [];
  const api: ApiClient = {
    resetScope() {},
    request<T>(method: string, path: string): Promise<T> {
      calls.push(`${method} ${path}`);
      if (path === "/v1/session") {
        if (live instanceof ApiProblem || live === null)
          return Promise.reject(live ?? new ApiProblem({ status: 401, code: "unauthorized" }));
        return Promise.resolve(live as T);
      }
      return Promise.resolve(LINKED as T);
    },
  };
  return { api, calls };
}

describe.each([
  ["a", "anna@a.example"],
  ["b", "ben@b.example"],
])("the callback with a live session (workspace %s)", (org, email) => {
  it("names the signed-in address, and posts nothing until a press", async () => {
    const { api, calls } = apiWith(session(email, org));
    render(<Callback api={api} onSignedIn={() => undefined} sessionMayBeLive={() => true} />);
    const ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain(`You are signed in as ${email}.`);
    expect(document.activeElement?.textContent).toBe("Stay signed in");
    expect(calls).toEqual(["GET /v1/session"]);
    expect(window.location.href).not.toContain("tok-x");
  });

  it("Stay signed in keeps the session and never posts the token", async () => {
    const { api, calls } = apiWith(session(email, org));
    let stayed = 0;
    let signedIn = 0;
    render(
      <Callback
        api={api}
        onSignedIn={() => (signedIn += 1)}
        sessionMayBeLive={() => true}
        onStay={() => (stayed += 1)}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Stay signed in" }));
    expect(stayed).toBe(1);
    expect(signedIn).toBe(0);
    expect(calls).toEqual(["GET /v1/session"]);
  });

  it("Sign in with the link posts the token once and signs in", async () => {
    const { api, calls } = apiWith(session(email, org));
    const seen: SignedIn[] = [];
    render(<Callback api={api} onSignedIn={(s) => seen.push(s)} sessionMayBeLive={() => true} />);
    const go = await screen.findByRole("button", { name: "Sign in with the link" });
    fireEvent.click(go);
    fireEvent.click(go);
    await waitFor(() => {
      expect(seen).toEqual([LINKED]);
    });
    expect(calls).toEqual(["GET /v1/session", "POST /v1/auth/magic-link/verify"]);
  });
});

describe("the callback with no live session signs in at once, as before", () => {
  it.each([
    ["no session cookie", null, false, ["POST /v1/auth/magic-link/verify"]],
    [
      "a cookie, but the session answers 401",
      null,
      true,
      ["GET /v1/session", "POST /v1/auth/magic-link/verify"],
    ],
  ] as const)("%s", async (_name, live, cookie, expected) => {
    const { api, calls } = apiWith(live);
    const seen: SignedIn[] = [];
    render(<Callback api={api} onSignedIn={(s) => seen.push(s)} sessionMayBeLive={() => cookie} />);
    await waitFor(() => {
      expect(seen).toEqual([LINKED]);
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls).toEqual(expected);
  });
});

describe("a session check that fails other than by 401 asks too, without an address (C14)", () => {
  it.each([
    ["a 503", new ApiProblem({ status: 503, code: "service_unavailable" })],
    ["no network", new TypeError("Failed to fetch")],
  ])("%s", async (_name, failure) => {
    const calls: string[] = [];
    const seen: SignedIn[] = [];
    const api: ApiClient = {
      resetScope() {},
      request<T>(method: string, path: string): Promise<T> {
        calls.push(`${method} ${path}`);
        return path === "/v1/session" ? Promise.reject(failure) : Promise.resolve(LINKED as T);
      },
    };
    render(<Callback api={api} onSignedIn={(s) => seen.push(s)} sessionMayBeLive={() => true} />);
    const ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain("You may already be signed in on this browser.");
    expect(calls).toEqual(["GET /v1/session"]);
    fireEvent.click(screen.getByRole("button", { name: "Sign in with the link" }));
    await waitFor(() => {
      expect(seen).toEqual([LINKED]);
    });
  });
});

describe("the whole App, with a session cookie and a 401 (C14)", () => {
  it("signs in with the link at once, and the session guard keeps the callback page", async () => {
    window.history.replaceState(null, "", "/auth/callback#token=tok-app");
    const { App } = await import("../src/App.js");
    const { createApiClient } = await import("../src/api.js");
    const keys: string[] = [];
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    const answers: Record<string, (() => Response)[]> = {
      "GET /v1/session": [() => json(401, { code: "unauthorized" })],
      "POST /v1/auth/magic-link/verify": [
        () => json(200, { ...session("anna@a.example", "a"), csrf_token: "c" }),
      ],
    };
    // A real client over a scripted server, as app.test.tsx has it: anything else is no network.
    const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${url instanceof Request ? url.url : url.toString()}`;
      keys.push(key);
      const next = answers[key]?.shift();
      return next ? Promise.resolve(next()) : Promise.reject(new TypeError("network"));
    };
    const client = createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf-a");
    render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
    await waitFor(() => {
      expect(keys).toContain("POST /v1/auth/magic-link/verify");
    });
    await screen.findByText("Signed in as anna@a.example · Client a");
    expect(keys.filter((k) => /\/v1\/(session|auth\/)/.test(k)).slice(0, 2)).toEqual([
      "GET /v1/session",
      "POST /v1/auth/magic-link/verify",
    ]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

/** The whole App over a scripted server, as app.test.tsx has it: anything else is no network. */
async function app(script: Record<string, (() => Response)[]>) {
  const { App } = await import("../src/App.js");
  const { createApiClient } = await import("../src/api.js");
  const keys: string[] = [];
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url instanceof Request ? url.url : url.toString()}`;
    keys.push(key);
    const next = script[key]?.shift();
    return next ? Promise.resolve(next()) : Promise.reject(new TypeError("network"));
  };
  const client = createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf-a");
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  const auth = () => keys.filter((k) => /\/v1\/(session|auth\/)/.test(k));
  return { auth };
}
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("the whole App with a live session (the independent review of #2755)", () => {
  it.each([
    ["a", "anna@a.example"],
    ["b", "ben@b.example"],
  ])(
    "workspace %s: a refocus keeps the question, and Stay keeps the session",
    async (org, email) => {
      window.history.replaceState(null, "", "/auth/callback#token=tok-live");
      const live = { ...session(email, org), locked: false };
      const { auth } = await app({
        "GET /v1/session": [() => reply(200, live), () => reply(200, live), () => reply(200, live)],
      });
      const ask = await screen.findByRole("alertdialog");
      expect(ask.textContent).toContain(`You are signed in as ${email}.`);
      // Looking at the mail tab and back: the App must not reload the session under the question.
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.getByRole("alertdialog")).toBe(ask);
      fireEvent.click(screen.getByRole("button", { name: "Stay signed in" }));
      await screen.findByText(`Signed in as ${email} · Client ${org}`);
      expect(window.location.pathname).toBe("/overview");
      expect(auth()).not.toContain("POST /v1/auth/magic-link/verify");
    },
  );

  it("a locked session's 403 asks without an address, and the link can still sign in", async () => {
    window.history.replaceState(null, "", "/auth/callback#token=tok-locked");
    const { auth } = await app({
      "GET /v1/session": [() => reply(403, { code: "account_locked" })],
      "POST /v1/auth/magic-link/verify": [
        () => reply(200, { ...session("anna@a.example", "a"), csrf_token: "c" }),
      ],
    });
    const ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain("You may already be signed in on this browser.");
    expect(screen.queryByText("This account is locked. Contact support.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in with the link" }));
    await screen.findByText("Signed in as anna@a.example · Client a");
    expect(auth()).toEqual(["GET /v1/session", "POST /v1/auth/magic-link/verify"]);
  });
});

describe("the question's other ways out (the independent review of #2755)", () => {
  it("after Stay, nothing is left to post", async () => {
    const { api, calls } = apiWith(session("anna@a.example", "a"));
    render(
      <Callback
        api={api}
        onSignedIn={() => undefined}
        sessionMayBeLive={() => true}
        onStay={() => undefined}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Stay signed in" }));
    expect(screen.queryByRole("button", { name: "Sign in with the link" })).toBeNull();
    expect(calls).toEqual(["GET /v1/session"]);
  });

  it("Escape is Stay", async () => {
    const { api, calls } = apiWith(session("anna@a.example", "a"));
    let stayed = 0;
    render(
      <Callback
        api={api}
        onSignedIn={() => undefined}
        sessionMayBeLive={() => true}
        onStay={() => (stayed += 1)}
      />,
    );
    fireEvent.keyDown(await screen.findByRole("alertdialog"), { key: "Escape" });
    expect(stayed).toBe(1);
    expect(calls).toEqual(["GET /v1/session"]);
  });

  it("a 200 that is not a session asks, without an address", async () => {
    const calls: string[] = [];
    const api: ApiClient = {
      resetScope() {},
      request<T>(method: string, path: string): Promise<T> {
        calls.push(`${method} ${path}`);
        return Promise.resolve((path === "/v1/session" ? { user: {} } : LINKED) as T);
      },
    };
    render(<Callback api={api} onSignedIn={() => undefined} sessionMayBeLive={() => true} />);
    const ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain("You may already be signed in on this browser.");
    expect(calls).toEqual(["GET /v1/session"]);
  });

  it("under StrictMode: one check and one post", async () => {
    const { StrictMode } = await import("react");
    const { api, calls } = apiWith(null);
    const seen: SignedIn[] = [];
    render(
      <StrictMode>
        <Callback api={api} onSignedIn={(s) => seen.push(s)} sessionMayBeLive={() => true} />
      </StrictMode>,
    );
    await waitFor(() => {
      expect(seen).toEqual([LINKED]);
    });
    expect(calls).toEqual(["GET /v1/session", "POST /v1/auth/magic-link/verify"]);
  });
});
