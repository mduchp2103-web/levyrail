// R7-12b (C12, round 7): a session the server ended under an open page turned it into a bare
// sign-in form; nothing said that the session had ended, and signing in again opened the Overview
// instead of the page the person was on. Now the sign-in card says so, and a sign-in by the e-mail's
// code on this tab goes back to that dashboard path. A sign-out the person asked for says nothing
// of the kind. Two people in two workspaces.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(async () => {
  cleanup();
  vi.unstubAllEnvs();
  vi.resetModules();
  // A sign-out announces itself to the other tabs; let that message pass before the next test.
  await new Promise((r) => setTimeout(r, 50));
});

const ENDED = "Your session ended, so nothing more was recorded. Sign in again.";
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const session = (who: string, org: string) => ({
  user: { id: `u-${who}`, display_name: who, email: `${who}@${org}.example` },
  org: { id: `org-${org}`, name: `Client ${org.toUpperCase()}` },
  expires_at: "2099-12-01T08:00:00Z",
  locked: false,
});

async function server(script: Record<string, (() => Response)[]>, otherwise?: () => Response) {
  // From the same module instance as App, so its ApiProblem is the one App knows.
  const { createApiClient } = await import("../src/api.js");
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url instanceof Request ? url.url : url.toString()}`;
    const next = script[key]?.shift();
    if (next) return Promise.resolve(next());
    return otherwise ? Promise.resolve(otherwise()) : Promise.reject(new TypeError("network"));
  };
  return createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf-a");
}

async function app() {
  return (await import("../src/App.js")).App;
}
const noHumanCheck = () => Promise.resolve("token");
const focus = () => {
  window.dispatchEvent(new Event("focus"));
};

describe.each([
  ["anna", "a", "/budgets"],
  ["ben", "b", "/connections"],
])("a session that ended under %s's page", (who, org, page) => {
  it("is said on the sign-in card, and the code's sign-in goes back to that page", async () => {
    window.history.replaceState(null, "", page);
    const s = session(who, org);
    vi.stubEnv("VITE_LEVYRAIL_SIGNIN_CODE", "1");
    const client = await server({
      "GET /v1/session": [() => json(200, s), () => json(401, { code: "unauthorized" })],
      "POST /v1/auth/magic-link": [() => json(202, { status: "sent" })],
      "POST /v1/auth/sign-in-code/verify": [() => json(200, { ...s, csrf_token: "c" })],
    });
    const App = await app();
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText(`Signed in as ${who}@${org}.example · Client ${org.toUpperCase()}`);
    focus();
    expect((await screen.findByText(ENDED, { exact: false })).getAttribute("role")).toBe("status");

    fireEvent.change(screen.getByLabelText("E-mail"), {
      target: { value: `${who}@${org}.example` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send sign-in link" }));
    const code = await screen.findByLabelText("Or type the six-digit code from the e-mail");
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.submit(code.closest("form") as HTMLFormElement);
    await waitFor(() => {
      expect(window.location.pathname).toBe(page);
    });
  });

  it("is not said after a sign-out the person asked for", async () => {
    window.history.replaceState(null, "", page);
    vi.stubEnv("VITE_LEVYRAIL_SIGNIN_CODE", "1");
    const client = await server({
      "GET /v1/session": [() => json(200, session(who, org))],
      "DELETE /v1/session": [() => new Response(null, { status: 204 })],
    });
    const App = await app();
    render(<App client={client} humanCheck={noHumanCheck} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await screen.findByLabelText("E-mail");
    expect(screen.queryByText(ENDED, { exact: false })).toBeNull();
  });
});

describe.each([
  ["anna", "a"],
  ["ben", "b"],
])("the first 401 from a page's own requests (%s; C12 on R7-12b)", (who, org) => {
  it("says the session ended, even when more 401s follow it", async () => {
    window.history.replaceState(null, "", "/overview");
    const client = await server({ "GET /v1/session": [() => json(200, session(who, org))] }, () =>
      json(401, { code: "unauthorized" }),
    );
    const App = await app();
    render(<App client={client} humanCheck={noHumanCheck} />);
    expect((await screen.findByText(ENDED)).getAttribute("role")).toBe("status");
    await new Promise((r) => setTimeout(r, 50)); // the other reads' 401s land too
    expect(screen.getByText(ENDED)).toBeTruthy();
  });
});

describe.each([
  ["anna", "a", "/auth/sign-in?next=used"],
  ["ben", "b", "//elsewhere.example/x"],
])("a session that ended under %s's %s (C7 S1 on #2665)", (who, org, where) => {
  it("says so, and the code's sign-in goes to the Overview, never back there", async () => {
    window.history.replaceState(null, "", "/budgets");
    const s = session(who, org);
    vi.stubEnv("VITE_LEVYRAIL_SIGNIN_CODE", "1");
    const client = await server({
      "GET /v1/session": [() => json(200, s), () => json(401, { code: "unauthorized" })],
      "POST /v1/auth/magic-link": [() => json(202, { status: "sent" })],
      "POST /v1/auth/sign-in-code/verify": [() => json(200, { ...s, csrf_token: "c" })],
    });
    const App = await app();
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText(`Signed in as ${who}@${org}.example · Client ${org.toUpperCase()}`);
    // The address changes under the page without the router (a path this dashboard never draws).
    window.history.replaceState(null, "", `${window.location.origin}${where}`);
    expect(`${window.location.pathname}${window.location.search}`).toBe(where);
    focus();
    expect((await screen.findByText(ENDED)).getAttribute("role")).toBe("status");

    fireEvent.change(screen.getByLabelText("E-mail"), {
      target: { value: `${who}@${org}.example` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send sign-in link" }));
    const code = await screen.findByLabelText("Or type the six-digit code from the e-mail");
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.submit(code.closest("form") as HTMLFormElement);
    await waitFor(() => {
      expect(window.location.pathname).toBe("/overview");
    });
  });
});
