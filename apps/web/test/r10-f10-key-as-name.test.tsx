// R10-F10 (C12, round 3 R10, row 27): an API key pasted into "Agent name" was accepted and sent,
// since a 60-character `lr_live_…` fits the name rule. The form now refuses a name that starts
// like a key (`lr_live_` or `lr_test_`, any case, spaces around it trimmed): nothing is sent, the
// field is emptied so the key is no longer on screen, and a line says why. A name that only
// contains such text elsewhere is still a name. The contract's side is C3's. Two workspaces.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { looksLikeKey } from "../src/planned-account.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const KEY_LINE =
  "That looks like an API key, not an agent name, so it was not sent. Type a name for the agent.";

describe("looksLikeKey", () => {
  it("a name that starts like a key, in any case or with spaces around it", () => {
    for (const v of [
      "lr_live_abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqr",
      "lr_test_x",
      "  LR_LIVE_abc ",
      "Lr_Test_abc",
    ])
      expect(looksLikeKey(v)).toBe(true);
    for (const v of ["sample-agent", "lr_live", "my-lr_live_agent", "lr-live-agent", ""])
      expect(looksLikeKey(v)).toBe(false);
  });
});

describe.each([
  ["a", ORG_A, "lr_live_k3y0f0rgA0000000000000000000000000000000000000000000"],
  ["b", ORG_B, "  lr_test_k3y0f0rgB000000000000000000000000000000000000 "],
])("a key pasted into Agent name (org %s)", (_n, org, pasted) => {
  it("is not sent, leaves the screen, and the line says why", async () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(org);
    const created: unknown[] = [];
    render(
      <ApiKeys
        api={{
          ...fake,
          createApiKey: (body) => {
            created.push(body);
            return fake.createApiKey(body);
          },
        }}
      />,
    );
    await screen.findByRole("button", { name: "Create key" });
    const name = screen.getByLabelText<HTMLInputElement>("Agent name");
    fireEvent.change(name, { target: { value: pasted } });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    expect((await screen.findByText(KEY_LINE)).getAttribute("role")).toBe("alert");
    expect(created).toEqual([]);
    expect(name.value).toBe("");
    expect(screen.queryByTestId("new-key")).toBeNull();
    expect(document.body.textContent).not.toContain(pasted.trim());
  });

  it("a plain name is still sent", async () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(org);
    const created: unknown[] = [];
    render(
      <ApiKeys
        api={{
          ...fake,
          createApiKey: (body) => {
            created.push(body);
            return fake.createApiKey(body);
          },
        }}
      />,
    );
    await screen.findByRole("button", { name: "Create key" });
    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "lr-live-agent" } });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    await screen.findByTestId("new-key");
    expect(created).toEqual([{ kind: "agent", agent_name: "lr-live-agent" }]);
    expect(screen.queryByText(KEY_LINE)).toBeNull();
  });
});
