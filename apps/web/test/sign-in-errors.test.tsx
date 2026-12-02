import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { SignIn } from "../src/SignIn.js";

afterEach(cleanup);

function failing(error: unknown): ApiClient {
  return {
    resetScope() {},
    request: () => Promise.reject(error instanceof Error ? error : new Error(String(error))),
  };
}
async function submitWith(api: ApiClient) {
  render(<SignIn api={api} humanCheck={() => Promise.resolve("t")} />);
  fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.com" } });
  fireEvent.click(screen.getByRole("button"));
  return (await screen.findByRole("alert")).textContent;
}

describe("sign-in form: what a person is told when the link was not sent (ADR-005 §2.1)", () => {
  it.each([
    ["rate_limited", 429, "Too many attempts. Please wait a few minutes."],
    ["validation_failed", 400, "Please enter a valid e-mail address."],
    ["service_unavailable", 503, "Could not send the link. Please try again."],
  ])("%s", async (code, status, text) => {
    expect(await submitWith(failing(new ApiProblem({ status, code })))).toBe(text);
  });

  it("an error that is not an API problem (no network) gets the generic message", async () => {
    expect(await submitWith(failing(new TypeError("Failed to fetch")))).toBe(
      "Could not send the link. Please try again.",
    );
  });

  it("never says whether the address has an account, whatever the failure", async () => {
    const text = await submitWith(failing(new ApiProblem({ status: 404, code: "not_found" })));
    expect(text).not.toMatch(/no account|not registered|unknown address|exists/i);
  });
});
