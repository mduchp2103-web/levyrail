// F13-28 follow-up (nits 5 and 6 of the independent review of #2755): the question's name is its
// first sentence and the rest describes it; after "Sign in with the link" the focus moves to the
// line that replaced the pressed button, not to the page's body; and the App's "Stay signed in"
// moves through the router. Two workspaces, each with its own signed-in address.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { Callback, type SignedIn } from "../src/Callback.js";
import { lastMoveOf } from "../src/router.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/auth/callback#token=tok-y");
});

const session = (email: string, org: string): SignedIn => ({
  user: { id: `u-${org}`, display_name: null, email },
  org: { id: `o-${org}`, name: `Client ${org}` },
  expires_at: "2027-01-01T00:00:00Z",
});

function apiWith(live: SignedIn, verify: () => Promise<unknown>) {
  const api: ApiClient = {
    resetScope() {},
    request<T>(_method: string, path: string): Promise<T> {
      return (path === "/v1/session" ? Promise.resolve(live) : verify()) as Promise<T>;
    },
  };
  return api;
}
const MORE =
  "This link signs this browser into the account it was sent to instead. Only go on if you asked for this link yourself.";

describe.each([
  ["a", "anna@a.example"],
  ["b", "ben@b.example"],
])("the question in workspace %s", (org, email) => {
  it("is named by its first sentence and described by the rest", async () => {
    const api = apiWith(session(email, org), () => new Promise(() => undefined));
    render(<Callback api={api} onSignedIn={() => undefined} sessionMayBeLive={() => true} />);
    const ask = await screen.findByRole("alertdialog", { name: `You are signed in as ${email}.` });
    const more = document.getElementById(ask.getAttribute("aria-describedby") ?? "");
    expect(more?.textContent.replace(/\s+/g, " ").trim()).toBe(MORE);
  });

  it("after Sign in with the link, the focus is on the line that says what happens", async () => {
    const api = apiWith(session(email, org), () => new Promise(() => undefined));
    render(<Callback api={api} onSignedIn={() => undefined} sessionMayBeLive={() => true} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with the link" }));
    const status = await screen.findByRole("status");
    expect(document.activeElement).toBe(status);
  });

  it("when the link fails after the press, the focus is on the error", async () => {
    const api = apiWith(session(email, org), () =>
      Promise.reject(new ApiProblem({ status: 400, code: "invalid_token" })),
    );
    render(<Callback api={api} onSignedIn={() => undefined} sessionMayBeLive={() => true} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with the link" }));
    const alert = await screen.findByRole("alert");
    expect(document.activeElement).toBe(alert);
  });
});

it("without a press, the status line does not take the focus", async () => {
  const api = apiWith(session("anna@a.example", "a"), () => new Promise(() => undefined));
  render(<Callback api={api} onSignedIn={() => undefined} sessionMayBeLive={() => false} />);
  await screen.findByRole("status");
  expect(document.activeElement).toBe(document.body);
});

describe("the App's Stay signed in", () => {
  it.each([
    ["a", "anna@a.example"],
    ["b", "ben@b.example"],
  ])("workspace %s: moves to the overview through the router", async (org, email) => {
    const { App } = await import("../src/App.js");
    const { createApiClient } = await import("../src/api.js");
    const live = { ...session(email, org), locked: false };
    const reply = () =>
      new Response(JSON.stringify(live), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) =>
      `${init?.method ?? "GET"} ${url instanceof Request ? url.url : url.toString()}` ===
      "GET /v1/session"
        ? Promise.resolve(reply())
        : Promise.reject(new TypeError("network"));
    render(
      <App
        client={createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf-a")}
        humanCheck={() => Promise.reject(new Error("not used"))}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Stay signed in" }));
    await screen.findByText(`Signed in as ${email} · Client ${org}`);
    expect(window.location.pathname).toBe("/overview");
    expect(lastMoveOf().kind).toBe("replace");
  });
});
