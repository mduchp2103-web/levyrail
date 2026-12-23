import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { App } from "../src/App.js";
import { ApiProblem, RequestTimeout, createApiClient, type ApiClient } from "../src/api.js";
import { EmailCheck, createEmailCheckApi, forgetEmailCheckToken } from "../src/EmailCheck.js";

afterEach(cleanup);
const PAGE = "/settings/approval-channels/email";
const TOKEN = "tok-canary-0123456789abcdef";
beforeEach(() => {
  forgetEmailCheckToken();
  window.history.replaceState(null, "", `${PAGE}#token=${TOKEN}`);
});

interface Sent {
  method: string;
  path: string;
  body: unknown;
}
function client(answer: () => Promise<unknown>) {
  const sent: Sent[] = [];
  const api: ApiClient = {
    resetScope() {},
    request: (method: string, path: string, body?: unknown) => {
      sent.push({ method, path, body });
      return answer() as Promise<never>;
    },
  };
  return { api, sent };
}
const open = (c: ReturnType<typeof client>) =>
  render(<EmailCheck api={createEmailCheckApi(c.api)} />);
const press = () => fireEvent.click(screen.getByRole("button", { name: "Confirm this address" }));

describe("the page of the e-mail link (F2 spec §4.15)", () => {
  it("opening the link verifies nothing: no request until the button is pressed", async () => {
    const c = client(() => Promise.resolve({ state: "verified" }));
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    expect(c.sent).toEqual([]);
  });

  it("takes the token from the fragment and removes it from the address bar and the page", async () => {
    const c = client(() => Promise.resolve({ state: "verified" }));
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain(TOKEN);
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it("the button sends the token once, as the body of the confirm route", async () => {
    const c = client(() => Promise.resolve({ state: "verified" }));
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    press();
    await screen.findByText("The address is confirmed. You can close this page.");
    expect(c.sent).toEqual([
      {
        method: "POST",
        path: "/v1/notifications/email-checks/confirm",
        body: { token: TOKEN },
      },
    ]);
  });

  it("a second press while it is sent does nothing", async () => {
    let finish: (v: unknown) => void = () => undefined;
    const c = client(() => new Promise((resolve) => (finish = resolve)));
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    press();
    const button = screen.getByRole("button", { name: "Confirm this address" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(c.sent).toHaveLength(1);
    finish({ state: "verified" });
    await screen.findByText(/is confirmed/);
  });

  it("an unknown, expired, used or other org's token is the same 404 and the same words, without the token", async () => {
    const c = client(() => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })));
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    press();
    const text = (await screen.findByRole("alert")).textContent;
    expect(text).toMatch(/^This link is not valid here: it may have expired/);
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(screen.queryByRole("button")).toBeNull(); // the token is spent: no second try with it
  });

  it("a 429 does not blame the link", async () => {
    const c = client(() => Promise.reject(new ApiProblem({ status: 429, code: "rate_limited" })));
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    press();
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Too many attempts/);
  });

  it.each([
    ["no network", () => Promise.reject(new TypeError("fetch failed"))],
    ["a timeout", () => Promise.reject(new RequestTimeout())],
    ["a proxy's page", () => Promise.reject(new ApiProblem({ status: 502, code: "unknown" }))],
  ])(
    "%s: says no clear answer arrived, never that the address is confirmed or the link bad",
    async (_, answer) => {
      const c = client(answer);
      open(c);
      await screen.findByRole("button", { name: "Confirm this address" });
      press();
      const text = (await screen.findByRole("alert")).textContent;
      expect(text).toMatch(/^No clear answer arrived/);
      expect(c.sent).toHaveLength(1); // never sent again by the page
    },
  );

  it("another refusal of the API is shown with its code, and the link is to be opened again", async () => {
    const c = client(() =>
      Promise.reject(new ApiProblem({ status: 400, code: "validation_failed" })),
    );
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    press();
    const text = (await screen.findByRole("alert")).textContent;
    expect(text).toContain("(validation_failed)");
    expect(text).toMatch(/open the link from the e-mail again/i);
  });

  it.each([
    ["no fragment", PAGE],
    ["an empty token", `${PAGE}#token=`],
    ["another fragment", `${PAGE}#other=1`],
  ])(
    "%s: says to open the link of the e-mail again, shows no button, sends nothing",
    async (_, url) => {
      window.history.replaceState(null, "", url);
      const c = client(() => Promise.resolve({ state: "verified" }));
      open(c);
      expect((await screen.findByRole("alert")).textContent).toMatch(
        /opens from the link in the e-mail/,
      );
      expect(screen.queryByRole("button")).toBeNull();
      expect(c.sent).toEqual([]);
    },
  );
});

// Review of the page (independent subagent, 6abb50eb): findings 1, 3, 4 and the test gaps of 7.

describe("the token is out of the address bar before anything else runs", () => {
  beforeEach(() => {
    forgetEmailCheckToken();
    window.history.replaceState(null, "", `${PAGE}#token=${TOKEN}`);
  });
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  it("signed out: the sign-in form is shown with the fragment already gone, so a script of that page (Turnstile) never sees it", async () => {
    const client = createApiClient(
      () => Promise.resolve(json(401, { code: "unauthorized" })),
      () => "",
    );
    render(<App client={client} humanCheck={() => Promise.reject(new Error("unused"))} />);
    await screen.findByLabelText("E-mail");
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain(TOKEN);
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("signed out and back in (another tab, same path): the page still has its token, held in memory", async () => {
    let signedIn = false;
    const session = {
      user: { id: "u1", display_name: null, email: "a@example.test" },
      org: { id: "o1", name: "Org" },
      expires_at: "2026-12-09T00:00:00Z",
    };
    const client = createApiClient(
      () => {
        return Promise.resolve(signedIn ? json(200, session) : json(401, { code: "unauthorized" }));
      },
      () => "csrf",
    );
    render(<App client={client} humanCheck={() => Promise.reject(new Error("unused"))} />);
    await screen.findByLabelText("E-mail");
    expect(window.location.hash).toBe("");
    signedIn = true;
    window.dispatchEvent(new Event("focus")); // the tab asks the session again
    await screen.findByRole("button", { name: "Confirm this address" });
    expect(window.location.pathname).toBe(PAGE);
    expect(window.location.href).not.toContain(TOKEN);
  });
});

describe("what the page says and keeps (review findings 3, 4, 7)", () => {
  beforeEach(() => {
    forgetEmailCheckToken();
    window.history.replaceState(null, "", `${PAGE}#token=${TOKEN}`);
  });

  it.each([
    ["401 unauthorized", 401, "unauthorized"],
    ["403 session_required", 403, "session_required"],
    ["409 session_changed", 409, "session_changed"],
  ])(
    "%s did not use the token: it says to sign in to the workspace that asked and open the link again, not to ask for a new mail",
    async (_, status, code) => {
      const c = client(() => Promise.reject(new ApiProblem({ status, code })));
      open(c);
      await screen.findByRole("button", { name: "Confirm this address" });
      press();
      const text = (await screen.findByRole("alert")).textContent;
      expect(text).toMatch(/sign in to the workspace that asked/i);
      expect(text).toMatch(/open the link from the e-mail again/i);
      expect(text).not.toMatch(/new link|notification settings/i);
    },
  );

  it("a 404 says what to do for a person with several workspaces, and points to no screen that does not exist", async () => {
    const c = client(() => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })));
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    press();
    const text = (await screen.findByRole("alert")).textContent;
    expect(text).toMatch(/several workspaces/);
    expect(text).not.toMatch(/notification settings/);
  });

  it("an answer that is not {state:'verified'} is never shown as confirmed", async () => {
    const c = client(() => Promise.resolve({ state: "pending" }));
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    press();
    expect((await screen.findByRole("alert")).textContent).toMatch(/^No clear answer arrived/);
    expect(screen.queryByText(/is confirmed/)).toBeNull();
  });

  it("works under StrictMode (effects run twice): the token is kept and sent once", async () => {
    const c = client(() => Promise.resolve({ state: "verified" }));
    render(
      <StrictMode>
        <EmailCheck api={createEmailCheckApi(c.api)} />
      </StrictMode>,
    );
    await screen.findByRole("button", { name: "Confirm this address" });
    press();
    await screen.findByText(/is confirmed/);
    expect(c.sent).toEqual([
      { method: "POST", path: "/v1/notifications/email-checks/confirm", body: { token: TOKEN } },
    ]);
  });

  it("the token is in no attribute, no storage and no console line, before or after the press", async () => {
    const logged: unknown[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a)),
    );
    try {
      const c = client(() => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })));
      open(c);
      await screen.findByRole("button", { name: "Confirm this address" });
      expect(document.documentElement.outerHTML).not.toContain(TOKEN);
      press();
      await screen.findByRole("alert");
      expect(document.documentElement.outerHTML).not.toContain(TOKEN);
      expect(JSON.stringify(logged)).not.toContain(TOKEN);
      expect(
        JSON.stringify(Object.keys(localStorage).map((k) => localStorage.getItem(k))),
      ).not.toContain(TOKEN);
      expect(
        JSON.stringify(Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k))),
      ).not.toContain(TOKEN);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it("while it is sent a status line says so, and the result takes the focus when the button goes", async () => {
    let finish: (v: unknown) => void = () => undefined;
    const c = client(() => new Promise((resolve) => (finish = resolve)));
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    press();
    await screen.findByText("Confirming…");
    finish({ state: "verified" });
    const done = await screen.findByText(/^The address is confirmed/);
    expect(document.activeElement).toBe(done);
  });
});
