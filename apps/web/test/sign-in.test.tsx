import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { Callback } from "../src/Callback.js";
import { SignIn } from "../src/SignIn.js";

afterEach(cleanup);

function recordingApi(answer: (path: string, body: unknown) => unknown): ApiClient & {
  calls: { method: string; path: string; body: unknown }[];
  resets: number;
} {
  const api = {
    calls: [] as { method: string; path: string; body: unknown }[],
    resets: 0,
    resetScope() {
      api.resets += 1;
    },
    request<T>(method: string, path: string, body?: unknown): Promise<T> {
      api.calls.push({ method, path, body });
      try {
        return Promise.resolve(answer(path, body) as T);
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
  };
  return api;
}

describe("sign-in form (ADR-005 §2.1)", () => {
  it("posts the address with the Turnstile token and shows the same neutral message", async () => {
    const api = recordingApi(() => ({ status: "sent" }));
    render(<SignIn api={api} humanCheck={() => Promise.resolve("ts-token")} />);
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.com" } });
    fireEvent.click(screen.getByRole("button"));
    await screen.findByRole("status");
    expect(screen.getByRole("status").textContent).toMatch(/if the address is valid/);
    expect(api.calls).toEqual([
      {
        method: "POST",
        path: "/v1/auth/magic-link",
        body: { email: "a@example.com", turnstile_token: "ts-token" },
      },
    ]);
  });

  it("sends nothing when the human check fails", async () => {
    const api = recordingApi(() => ({}));
    render(<SignIn api={api} humanCheck={() => Promise.reject(new Error("no"))} />);
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.com" } });
    fireEvent.click(screen.getByRole("button"));
    await screen.findByRole("alert");
    expect(api.calls).toEqual([]);
  });
});

describe("magic-link callback (ADR-005 §2.1)", () => {
  it("removes the token from the address bar and posts it exactly once", async () => {
    window.history.replaceState(null, "", "/auth/callback#token=tok123");
    const api = recordingApi(() => ({
      user: { id: "u", display_name: "a", email: "a@example.com" },
      org: { id: "o", name: "Sample workspace" },
      expires_at: "2026-12-01T00:00:00Z",
    }));
    let signedIn = 0;
    render(
      <StrictMode>
        <Callback api={api} onSignedIn={() => (signedIn += 1)} />
      </StrictMode>,
    );
    await waitFor(() => {
      expect(signedIn).toBe(1);
    });
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain("tok123");
    expect(api.calls).toEqual([
      { method: "POST", path: "/v1/auth/magic-link/verify", body: { token: "tok123" } },
    ]);
    expect(api.resets).toBe(1);
  });

  it("an invalid or used link shows one message and no session", async () => {
    window.history.replaceState(null, "", "/auth/callback#token=used");
    const api = recordingApi(() => {
      throw new ApiProblem({ status: 400, code: "invalid_token" });
    });
    let signedIn = 0;
    render(<Callback api={api} onSignedIn={() => (signedIn += 1)} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /invalid, expired or already used/,
    );
    expect(signedIn).toBe(0);
  });

  it("an answer that is not a session does not sign in (C4 review of #198)", async () => {
    window.history.replaceState(null, "", "/auth/callback#token=tok");
    for (const answer of [
      {},
      { user: { email: "a@example.com" } },
      { user: {}, org: { name: 1 } },
    ]) {
      const api = recordingApi(() => answer);
      let signedIn = 0;
      window.history.replaceState(null, "", "/auth/callback#token=tok");
      render(<Callback api={api} onSignedIn={() => (signedIn += 1)} />);
      await screen.findByRole("alert");
      expect(signedIn).toBe(0);
      cleanup();
    }
  });

  it("a network failure does not claim the link was used (C4 review of #198)", async () => {
    window.history.replaceState(null, "", "/auth/callback#token=tok");
    const api = recordingApi(() => {
      throw new TypeError("Failed to fetch");
    });
    let signedIn = 0;
    render(<Callback api={api} onSignedIn={() => (signedIn += 1)} />);
    const text = (await screen.findByRole("alert")).textContent;
    expect(text).toMatch(/Could not reach Levyrail/);
    expect(text).not.toMatch(/already used/);
    expect(api.calls.length).toBe(1);
    expect(window.location.href).not.toContain("tok");
    expect(signedIn).toBe(0);
  });

  it("no token → no request", async () => {
    window.history.replaceState(null, "", "/auth/callback");
    const api = recordingApi(() => ({}));
    render(<Callback api={api} onSignedIn={() => undefined} />);
    await screen.findByRole("alert");
    expect(api.calls).toEqual([]);
  });
});
