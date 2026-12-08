import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem, RequestTimeout, type ApiClient } from "../src/api.js";
import { EmailCheck, createEmailCheckApi } from "../src/EmailCheck.js";

afterEach(cleanup);
const PAGE = "/settings/notifications/email";
const TOKEN = "tok-canary-0123456789abcdef";
beforeEach(() => {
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
    expect(text).toMatch(/^This link is not valid: it may have expired/);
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

  it("a session that is not signed in to this workspace is a plain refusal, with its code", async () => {
    const c = client(() =>
      Promise.reject(new ApiProblem({ status: 403, code: "session_required" })),
    );
    open(c);
    await screen.findByRole("button", { name: "Confirm this address" });
    press();
    expect((await screen.findByRole("alert")).textContent).toContain("(session_required)");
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
