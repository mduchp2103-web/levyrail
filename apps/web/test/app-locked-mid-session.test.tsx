import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/");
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

/** A real client over a scripted server: path → answer (every request to it gets the same one). */
function serverOf(answers: Record<string, () => Response>) {
  const fetchImpl = (url: RequestInfo | URL) => {
    const path = (url instanceof Request ? url.url : url.toString()).split("?")[0] ?? "";
    const answer = answers[path];
    return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError("network"));
  };
  return createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf");
}

const LOCKED_TEXT = "This account is locked. Contact support.";

describe("app shell: an account locked while a screen is open", () => {
  it.each([
    ["/usage", "/v1/usage"],
    ["/keys", "/v1/api-keys"],
    ["/", "/v1/actions"],
  ])("a 403 account_locked on %s ends the signed-in state", async (screenPath, apiPath) => {
    window.history.replaceState(null, "", screenPath);
    const client = serverOf({
      "/v1/session": () => json(200, session("org-a", "Anna", "anna@a.example")),
      [apiPath]: () => json(403, { code: "account_locked" }),
      "/v1/kill-switch": () => json(403, { code: "account_locked" }),
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    expect((await screen.findByRole("alert")).textContent).toBe(LOCKED_TEXT);
    expect(screen.queryByText(/Signed in as/)).toBeNull();
    expect(screen.queryByText(/anna@a\.example/)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a 403 with another code keeps the screen and its own refusal (not 'locked')", async () => {
    window.history.replaceState(null, "", "/usage");
    const client = serverOf({
      "/v1/session": () => json(200, session("org-a", "Anna", "anna@a.example")),
      "/v1/usage": () => json(403, { code: "forbidden_scope" }),
      "/v1/kill-switch": () => json(403, { code: "forbidden_scope" }),
      "/v1/api-keys": () => json(403, { code: "forbidden_scope" }),
    });
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText(/Signed in as anna@a\.example/);
    await waitFor(() => {
      expect(screen.queryByText(LOCKED_TEXT)).toBeNull();
    });
    expect(screen.getByText(/Signed in as anna@a\.example/)).toBeTruthy();
  });
});
