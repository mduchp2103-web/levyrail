import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { Callback } from "../src/Callback.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/auth/callback#token=tok");
});

function failing(problem: ApiProblem): ApiClient {
  return { resetScope() {}, request: () => Promise.reject(problem) };
}
async function shown(problem: ApiProblem) {
  render(<Callback api={failing(problem)} onSignedIn={() => undefined} />);
  return (await screen.findByRole("alert")).textContent;
}

describe("sign-in callback: what each refusal of the verify request says (ADR-005 §2.1, api-spec §6.2)", () => {
  it.each([
    ["400 invalid_token", 400, "invalid_token"],
    ["400 validation_failed", 400, "validation_failed"],
  ])("%s: the link is invalid, expired or already used", async (_, status, code) => {
    expect(await shown(new ApiProblem({ status, code }))).toBe(
      "This sign-in link is invalid, expired or already used. Please request a new one.",
    );
  });

  it("a locked account says so", async () => {
    expect(await shown(new ApiProblem({ status: 403, code: "account_locked" }))).toBe(
      "This account is locked. Contact support.",
    );
  });

  it.each([
    ["rate_limited", "rate_limited"],
    ["a 429 page of an edge proxy", "unknown"],
  ])(
    "429 (%s) does not blame the link: the token was not used, so opening it again later works",
    async (_, code) => {
      const text = await shown(new ApiProblem({ status: 429, code }));
      expect(text).toBe(
        "Too many sign-in attempts right now. Open the link again later: it has not been used.",
      );
      expect(text).not.toMatch(/invalid|expired|already used/);
    },
  );

  it.each([
    ["500", 500, "internal"],
    ["503", 503, "service_unavailable"],
    ["a proxy's page", 502, "unknown"],
    ["a 400 page of a proxy (no problem code)", 400, "unknown"],
  ])(
    "%s does not claim the link was invalid or used: the server did not say so",
    async (_, status, code) => {
      const text = await shown(new ApiProblem({ status, code }));
      expect(text).toBe(
        "Could not finish signing you in. Open the link from your e-mail again, or request a new one.",
      );
      expect(text).not.toMatch(/invalid|expired|already used/);
    },
  );
});
