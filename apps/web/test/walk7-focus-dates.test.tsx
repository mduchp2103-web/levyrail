// Walk 7 (C5 8027810047) W7-4 and W7-8: after "Send sign-in link" the focus goes to the answer
// (sent or refused), not to <body>; the Created column of the key list reads as UTC text, never as
// the raw string.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { SignIn } from "../src/SignIn.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const api = (answer: () => unknown): ApiClient =>
  ({
    resetScope() {},
    request: () => {
      try {
        return Promise.resolve(answer());
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
  }) as unknown as ApiClient;

describe("sign-in: the focus follows the answer", () => {
  it("a sent link: the status has the focus", async () => {
    render(
      <SignIn api={api(() => ({ status: "sent" }))} humanCheck={() => Promise.resolve("t")} />,
    );
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.com" } });
    fireEvent.click(screen.getByRole("button"));
    const status = await screen.findByRole("status");
    await waitFor(() => {
      expect(document.activeElement).toBe(status);
    });
  });

  it("a failed human check: the alert has the focus, and says to reload the page", async () => {
    const refuse = () => {
      throw new ApiProblem({ status: 403, code: "turnstile_failed" });
    };
    render(<SignIn api={api(refuse)} humanCheck={() => Promise.resolve("t")} />);
    fireEvent.change(screen.getByLabelText("E-mail"), { target: { value: "a@example.com" } });
    fireEvent.click(screen.getByRole("button"));
    const alert = await screen.findByRole("alert");
    await waitFor(() => {
      expect(document.activeElement).toBe(alert);
    });
    expect(alert.textContent).toBe(
      "The human check did not pass. Reload the page and try once more.",
    );
  });
});

describe("API keys: Created is UTC text", () => {
  const open = (org: string) => {
    const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 2 });
    fake.signInAs(org);
    render(<ApiKeys api={fake} />);
    return fake;
  };

  it("the Created column reads as UTC text for each org", async () => {
    for (const org of [ORG_A, ORG_B]) {
      const fake = open(org);
      await waitFor(() => {
        expect(screen.queryByText("Loading…")).toBeNull();
      });
      fireEvent.change(screen.getByLabelText("Agent name"), {
        target: { value: `agent-${org.slice(-1)}` },
      });
      fireEvent.click(screen.getByRole("button", { name: "Create key" }));
      await screen.findByTestId("new-key");
      const listed = (await fake.listApiKeys()).data;
      const created = listed.map((k) => k.created_at);
      const cells = screen
        .getAllByRole("row")
        .slice(1)
        .map((r) => r.textContent);
      for (const iso of created) {
        expect(cells.join("|")).not.toContain(iso);
        expect(cells.join("|")).toMatch(/\d{1,2} [A-Z][a-z]{2} 20\d\d, \d\d:\d\d UTC/);
      }
      cleanup();
    }
  });
});
