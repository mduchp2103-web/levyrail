// C7's nits on #2770: (N1) the error after "Sign in with the link" is a new alert, not the status
// line with its role changed in place, which some screen readers do not announce; (N2) a later
// render does not take the focus back to the line once it has moved on. Two workspaces.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { Callback, type SignedIn } from "../src/Callback.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/auth/callback#token=tok-z");
});

const session = (email: string, org: string): SignedIn => ({
  user: { id: `u-${org}`, display_name: null, email },
  org: { id: `o-${org}`, name: `Client ${org}` },
  expires_at: "2027-01-01T00:00:00Z",
});

describe.each([
  ["a", "anna@a.example"],
  ["b", "ben@b.example"],
])("the line after the press (workspace %s)", (org, email) => {
  it("a failed link puts in a new alert, not the status line with another role", async () => {
    let fail: (e: unknown) => void = () => undefined;
    const api: ApiClient = {
      resetScope() {},
      request<T>(_m: string, path: string): Promise<T> {
        if (path === "/v1/session") return Promise.resolve(session(email, org) as T);
        return new Promise<T>((_r, reject) => {
          fail = reject;
        });
      },
    };
    render(<Callback api={api} onSignedIn={() => undefined} sessionMayBeLive={() => true} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with the link" }));
    const status = await screen.findByRole("status");
    fail(new ApiProblem({ status: 400, code: "invalid_token" }));
    const alert = await screen.findByRole("alert");
    expect(alert).not.toBe(status);
    expect(status.isConnected).toBe(false);
    expect(document.activeElement).toBe(alert);
  });

  it("once the focus has moved on, a later render does not take it back", async () => {
    const api: ApiClient = {
      resetScope() {},
      request<T>(_m: string, path: string): Promise<T> {
        if (path === "/v1/session") return Promise.resolve(session(email, org) as T);
        return new Promise<T>(() => undefined);
      },
    };
    const outside = document.createElement("button");
    document.body.append(outside);
    const { rerender } = render(
      <Callback api={api} onSignedIn={() => undefined} sessionMayBeLive={() => true} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with the link" }));
    expect(document.activeElement).toBe(await screen.findByRole("status"));
    outside.focus();
    rerender(<Callback api={api} onSignedIn={() => 1} sessionMayBeLive={() => true} />);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});
