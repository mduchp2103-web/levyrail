// The sign-in buttons' list is asked for alongside the session check when the browser holds no
// session cookie (measured on app.levyrail.com: the list came only after the session answer,
// about 300 ms later). With a session cookie nothing more is asked on load. A list asked for by
// one client is never used by another. Two tenants: A's and B's clients.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient, type ApiClient } from "../src/api.js";
import { OAuthSignIn, prefetchProviders } from "../src/OAuthSignIn.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const noHumanCheck = () => Promise.reject(new Error("not used"));

/** A server whose session answer waits until `answerSession` is called. */
function server(cookie: string) {
  const sent: string[] = [];
  let answerSession: () => void = () => undefined;
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    const path = (url instanceof Request ? url.url : url.toString()).split("?")[0] ?? "";
    sent.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/v1/session")
      return new Promise<Response>((ok) => {
        answerSession = () => {
          ok(json(401, { code: "unauthenticated" }));
        };
      });
    if (path === "/v1/auth/providers") return Promise.resolve(json(200, { providers: ["google"] }));
    return Promise.reject(new TypeError("network"));
  };
  return {
    client: createApiClient(fetchImpl, () => cookie),
    sent,
    answer: () => {
      answerSession();
    },
  };
}

describe("the sign-in buttons on load", () => {
  it.each([
    ["A", ""],
    ["B", "other=1"],
  ])(
    "no session cookie (%s): the list is asked for before the session answers, and once",
    async (_, cookie) => {
      const s = server(cookie);
      render(<App client={s.client} humanCheck={noHumanCheck} />);
      await new Promise((r) => setTimeout(r, 0));
      // Both on their way before the session answers.
      expect([...s.sent].sort()).toEqual(["GET /v1/auth/providers", "GET /v1/session"]);
      s.answer();
      await screen.findByRole("button", { name: "Continue with Google" });
      expect(s.sent.filter((r) => r === "GET /v1/auth/providers")).toHaveLength(1);
    },
  );

  it.each([
    ["A", "__Host-levyrail_csrf=csrf-a"],
    ["B", "x=1; __Host-levyrail_csrf=csrf-b"],
  ])("a session cookie (%s): nothing but the session is asked on load", async (_, cookie) => {
    const s = server(cookie);
    render(<App client={s.client} humanCheck={noHumanCheck} />);
    await new Promise((r) => setTimeout(r, 0));
    expect(s.sent).toEqual(["GET /v1/session"]);
    s.answer(); // the session had ended after all: the sign-in screen asks for its list then
    await screen.findByRole("button", { name: "Continue with Google" });
    expect(s.sent).toEqual(["GET /v1/session", "GET /v1/auth/providers"]);
  });
});

describe("a list asked for early", () => {
  const counting = (providers: string[]) => {
    const calls: string[] = [];
    const api: ApiClient = {
      request: <T,>(method: string, path: string) => {
        calls.push(`${method} ${path}`);
        return Promise.resolve({ providers } as T);
      },
      resetScope: () => undefined,
    };
    return { api, calls };
  };

  it("is used by the sign-in screen of the same client only, and only once", async () => {
    const a = counting(["google"]);
    const b = counting(["github"]);
    prefetchProviders(a.api);
    render(<OAuthSignIn api={b.api} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Continue with GitHub" });
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    expect(b.calls).toEqual(["GET /v1/auth/providers"]);
    cleanup();
    render(<OAuthSignIn api={a.api} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Continue with Google" });
    cleanup();
    render(<OAuthSignIn api={a.api} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Continue with Google" });
    expect(a.calls).toEqual(["GET /v1/auth/providers", "GET /v1/auth/providers"]);
  });

  it("that failed leaves the e-mail form alone and is not an unhandled rejection", async () => {
    const api: ApiClient = {
      request: () => Promise.reject(new TypeError("network")),
      resetScope: () => undefined,
    };
    prefetchProviders(api);
    await new Promise((r) => setTimeout(r, 0));
    render(<OAuthSignIn api={api} humanCheck={noHumanCheck} />);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText(/Continue with/)).toBeNull();
  });
});

describe("the client's session-cookie hint", () => {
  it("is true only with the CSRF cookie of a session", () => {
    const hint = (cookie: string) =>
      createApiClient(
        () => Promise.reject(new Error("unused")),
        () => cookie,
      ).hasSessionCookie?.();
    expect(hint("")).toBe(false);
    expect(hint("__Host-levyrail_csrfx=1")).toBe(false);
    expect(hint("a=1; __Host-levyrail_csrf=t")).toBe(true);
  });
});

describe("an early list that answers after the session", () => {
  it("still gives the buttons when the session said 401 first (real client)", async () => {
    const sent: string[] = [];
    let answerProviders: () => void = () => undefined;
    let open = false; // once answered, every later ask is answered at once
    const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
      const path = (url instanceof Request ? url.url : url.toString()).split("?")[0] ?? "";
      sent.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/v1/session") return Promise.resolve(json(401, { code: "unauthenticated" }));
      if (path === "/v1/auth/providers" && open)
        return Promise.resolve(json(200, { providers: ["github"] }));
      if (path === "/v1/auth/providers")
        return new Promise<Response>((ok) => {
          answerProviders = () => {
            open = true;
            ok(json(200, { providers: ["github"] }));
          };
        });
      return Promise.reject(new TypeError("network"));
    };
    render(<App client={createApiClient(fetchImpl, () => "")} humanCheck={noHumanCheck} />);
    await screen.findByLabelText("E-mail");
    answerProviders();
    await screen.findByRole("button", { name: "Continue with GitHub" });
    // The early answer came after the 401 reset the scope: asked once more, never more.
    expect(sent.filter((r) => r === "GET /v1/auth/providers")).toHaveLength(2);
  });
});
