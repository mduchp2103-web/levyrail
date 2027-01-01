// ADR-005 §20: the sign-in page names the other way in for everybody, before and after a request, and
// only when there is one. Two-tenant data: N/A (no tenant before sign-in).
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { ApiClient } from "../src/api.js";
import { OAuthSignIn } from "../src/OAuthSignIn.js";

afterEach(cleanup);
const api = (providers: string[]): ApiClient =>
  ({ request: () => Promise.resolve({ providers }) }) as unknown as ApiClient;
const show = (providers: string[]) =>
  render(<OAuthSignIn api={api(providers)} humanCheck={() => Promise.resolve("t")} />);

it.each([
  [["google", "github"], "No e-mail after a few minutes? Sign in with Google or GitHub."],
  [["github"], "No e-mail after a few minutes? Sign in with GitHub."],
])("with %j it says so", async (providers, text) => {
  show(providers);
  expect((await screen.findByText(/No e-mail after/)).textContent).toBe(text);
});

it("without a provider it says nothing", async () => {
  const { container } = show([]);
  await waitFor(() => {
    expect(container.querySelector("#human-check-oauth")).not.toBeNull();
  });
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByText(/No e-mail/)).toBeNull();
});
