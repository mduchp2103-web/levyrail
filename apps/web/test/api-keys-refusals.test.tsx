import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A } from "./fixtures.js";

afterEach(cleanup);

async function refused(code: string, status: number, kind: "agent" | "human") {
  const fake = createFakeAccountApi(twoAccounts());
  fake.signInAs(ORG_A);
  const created: unknown[] = [];
  render(
    <ApiKeys
      api={{
        ...fake,
        createApiKey: (body) => {
          created.push(body);
          return Promise.reject(new ApiProblem({ status, code }));
        },
      }}
    />,
  );
  await screen.findByText("No keys yet.");
  if (kind === "human")
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "human" } });
  else fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "my-agent" } });
  fireEvent.click(screen.getByRole("button", { name: "Create key" }));
  const alert = await screen.findByText(/./, { selector: "p[role='alert']" });
  expect(created).toEqual([kind === "human" ? { kind } : { kind, agent_name: "my-agent" }]);
  expect(screen.queryByTestId("new-key")).toBeNull(); // a refusal never shows a one-time key
  return alert.textContent;
}

describe("API keys: what a definite refusal of a create says", () => {
  it("the key limit says to revoke one first", async () => {
    expect(await refused("key_limit_reached", 409, "agent")).toBe(
      "This workspace has the maximum number of live keys. A live key is one that is not revoked: revoke a key you no longer use, then create the new one.",
    );
  });

  it("validation of an agent key explains the name rule, never the human-key wording", async () => {
    const text = await refused("validation_failed", 400, "agent");
    expect(text).toMatch(/^The agent name may hold letters, digits/);
    expect(text).not.toMatch(/human/i);
  });

  it("validation of a human key says the human key was not created, never the agent-name rule", async () => {
    const text = await refused("validation_failed", 400, "human");
    expect(text).toMatch(/^The human key was not created/);
    expect(text).not.toMatch(/agent name/i);
  });

  it("any other code is shown as the server's own code, and the page does not say a key was created", async () => {
    const text = await refused("csrf_failed", 403, "agent");
    expect(text).toBe("The key was not created (csrf_failed).");
  });
});
