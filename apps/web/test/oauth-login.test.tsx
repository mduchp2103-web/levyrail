import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { ApiProblem, type ApiClient, createApiClient } from "../src/api.js";
import {
  SIGN_IN_ERRORS,
  forgetSignInError,
  providerButtons,
  submitOAuthForm,
  takeSignInError,
} from "../src/oauth-login.js";
import { OAuthSignIn } from "../src/OAuthSignIn.js";
import { SignIn } from "../src/SignIn.js";

beforeEach(() => {
  forgetSignInError();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function apiWith(providers: () => unknown) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const api: ApiClient = {
    resetScope() {},
    request<T>(method: string, path: string, body?: unknown): Promise<T> {
      calls.push({ method, path, body });
      try {
        return Promise.resolve(
          (path === "/v1/auth/providers" ? providers() : { status: "sent" }) as T,
        );
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
  };
  return { api, calls };
}

describe("provider buttons (ADR-011 §2.6)", () => {
  it("shows one button for each provider the API lists, and only the ones the page knows", () => {
    expect(
      providerButtons({ providers: ["github", "apple", "google", "<img src=x>", 7, "google"] }),
    ).toEqual([
      { id: "github", label: "GitHub" },
      { id: "google", label: "Google" },
      { id: "google", label: "Google" },
    ]);
    expect(providerButtons(null)).toEqual([]);
    expect(providerButtons({})).toEqual([]);
    expect(providerButtons({ providers: "google" })).toEqual([]);
    expect(providerButtons({ providers: ["constructor", "__proto__", "toString"] })).toEqual([]);
  });

  it("renders the buttons the API lists and none when it lists none", async () => {
    const on = apiWith(() => ({ providers: ["google", "github"] }));
    render(<OAuthSignIn api={on.api} humanCheck={() => Promise.resolve("t")} />);
    await screen.findByRole("button", { name: "Continue with Google" });
    expect(screen.getByRole("button", { name: "Continue with GitHub" })).toBeTruthy();
    expect(on.calls).toEqual([{ method: "GET", path: "/v1/auth/providers", body: undefined }]);
    cleanup();
    const off = apiWith(() => ({ providers: [] }));
    render(<OAuthSignIn api={off.api} humanCheck={() => Promise.resolve("t")} />);
    await waitFor(() => {
      expect(off.calls).toHaveLength(1);
    });
    expect(screen.queryByText(/Continue with/)).toBeNull();
  });

  it("a failed providers request shows no button and no error", async () => {
    const { api, calls } = apiWith(() => {
      throw new ApiProblem({ status: 500, code: "internal" });
    });
    render(<OAuthSignIn api={api} humanCheck={() => Promise.resolve("t")} />);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Continue with/)).toBeNull();
  });

  it("a click asks for a human check with the action oauth_start and hands the token to the start route, never to the magic link", async () => {
    const { api, calls } = apiWith(() => ({ providers: ["google", "github"] }));
    const actions: (string | undefined)[] = [];
    const started: [string, string][] = [];
    render(
      <OAuthSignIn
        api={api}
        humanCheck={(a) => (actions.push(a), Promise.resolve("ts-oauth"))}
        startOAuth={(p, t) => {
          started.push([p, t]);
        }}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Continue with GitHub" }));
    await waitFor(() => {
      expect(started).toEqual([["github", "ts-oauth"]]);
    });
    expect(actions).toEqual(["oauth_start"]);
    expect(calls.map((c) => c.method + " " + c.path)).toEqual(["GET /v1/auth/providers"]);
  });

  it("the e-mail form still asks for the magic_link action", async () => {
    const { api } = apiWith(() => ({ providers: [] }));
    const actions: (string | undefined)[] = [];
    render(<SignIn api={api} humanCheck={(a) => (actions.push(a), Promise.resolve("ts-ml"))} />);
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send sign-in link" }));
    await screen.findByRole("status");
    expect(actions).toEqual([undefined]);
  });

  it("when the human check fails nothing is started and the person is told", async () => {
    const { api } = apiWith(() => ({ providers: ["google"] }));
    const started: string[] = [];
    render(
      <OAuthSignIn
        api={api}
        humanCheck={() => Promise.reject(new Error("no"))}
        startOAuth={(p) => {
          started.push(p);
        }}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Could not start the sign-in/);
    expect(started).toEqual([]);
  });
});

describe("the form that starts the flow (api-spec §6.2a)", () => {
  it("is a POST to the provider's start route with turnstile_token alone", () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    submitOAuthForm("google", "ts+/=value");
    expect(submit).toHaveBeenCalledTimes(1);
    const form = document.body.querySelector("form");
    expect(form?.method).toBe("post");
    expect(form?.getAttribute("action")).toBe("/v1/auth/oauth/google/start");
    expect(
      [...(form?.elements ?? [])].map((e) => [
        (e as HTMLInputElement).name,
        (e as HTMLInputElement).value,
      ]),
    ).toEqual([["turnstile_token", "ts+/=value"]]);
    form?.remove();
  });
});

describe("a failed provider sign-in comes back to /sign-in?error=<code>", () => {
  it.each(Object.keys(SIGN_IN_ERRORS))(
    "%s is shown as its own sentence and leaves the address bar",
    (code) => {
      window.history.replaceState(null, "", `/sign-in?error=${code}`);
      expect(takeSignInError()).toBe(code);
      expect(window.location.search).toBe("");
      // Asked again (a second render in development): the same code.
      expect(takeSignInError()).toBe(code);
      const { api } = apiWith(() => ({ providers: [] }));
      render(<OAuthSignIn api={api} humanCheck={() => Promise.resolve("t")} oauthError={code} />);
      expect(screen.getByRole("alert").textContent).toBe(SIGN_IN_ERRORS[code]);
    },
  );

  it("a code that is not on the closed list is dropped, not shown, and the address is still cleaned", () => {
    for (const bad of ["<script>alert(1)</script>", "toString", "oauth_denied%20x", ""]) {
      forgetSignInError();
      window.history.replaceState(null, "", `/sign-in?error=${bad}`);
      expect(takeSignInError()).toBeNull();
      expect(window.location.search).toBe("");
    }
  });

  it("is read only on /sign-in", () => {
    window.history.replaceState(null, "", "/keys?error=oauth_denied");
    expect(takeSignInError()).toBeNull();
    expect(window.location.search).toBe("?error=oauth_denied");
  });

  it("is forgotten once asked to", () => {
    window.history.replaceState(null, "", "/sign-in?error=oauth_failed");
    expect(takeSignInError()).toBe("oauth_failed");
    forgetSignInError();
    expect(takeSignInError()).toBeNull();
  });

  it("the app shows the message on the sign-in page, with the buttons, and the next attempt clears it", async () => {
    window.history.replaceState(null, "", "/sign-in?error=email_not_verified");
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    const answers: Record<string, () => Response> = {
      "GET /v1/session": () => json(401, { code: "unauthorized" }),
      "GET /v1/auth/providers": () => json(200, { providers: ["google"] }),
      "POST /v1/auth/magic-link": () => json(200, { status: "sent" }),
    };
    const client = createApiClient(
      (url: string | URL | Request, init?: RequestInit) => {
        const answer =
          answers[`${init?.method ?? "GET"} ${url instanceof Request ? url.url : url.toString()}`];
        return Promise.resolve(answer === undefined ? json(404, { code: "not_found" }) : answer());
      },
      () => "__Host-levyrail_csrf=csrf",
    );
    render(<App client={client} humanCheck={() => Promise.resolve("t")} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(SIGN_IN_ERRORS.email_not_verified);
    expect(window.location.search).toBe("");
    await screen.findByRole("button", { name: "Continue with Google" });
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send sign-in link" }));
    await screen.findByRole("status");
    expect(screen.queryByText(SIGN_IN_ERRORS.email_not_verified ?? "")).toBeNull();
  });
});
