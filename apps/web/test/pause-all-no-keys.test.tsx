// Walk 4, finding 5: with no active API key, the pause sheet says so in words, never
// "0 active API keys stop." Two tenants: each counts its own keys.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import type { ApiKey } from "../src/planned-account.js";
import { usePauseAll } from "../src/PauseAll.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});
afterEach(cleanup);

const key = (id: string, revoked: boolean): ApiKey => ({
  id,
  prefix: `lr_test_${id.slice(-8)}`,
  kind: "agent",
  agent_name: "agent",
  scopes: ["actions:write"],
  created_at: "2026-11-30T00:00:00Z",
  revoked_at: revoked ? "2026-12-01T00:00:00Z" : null,
});

/** Org A has no key at all; org B has one, revoked. Neither has an active key. */
function api(org: string): FakeAccountApi {
  const f = createFakeAccountApi([
    {
      orgId: ORG_A,
      user: { id: USER_A, display_name: "Anna" },
      keys: [],
      dailyLimit: 1,
      usedToday: 0,
    },
    {
      orgId: ORG_B,
      user: { id: USER_B, display_name: "Ben" },
      keys: [key("00000000-0000-4000-8000-0000000000b1", true)],
      dailyLimit: 1,
      usedToday: 0,
    },
  ]);
  f.signInAs(org);
  return f;
}

function Harness({ org }: { org: string }) {
  const { button, dialog } = usePauseAll(api(org), "/overview", `${org}:u`);
  return (
    <>
      {button}
      {dialog}
    </>
  );
}

describe.each([ORG_A, ORG_B])("org %s, no active API key", (org) => {
  it("the sheet says no API key is active, never a count of 0", async () => {
    render(<Harness org={org} />);
    fireEvent.click(await screen.findByRole("button", { name: "Pause all agents" }));
    const dialog = await screen.findByRole("dialog", { name: "Pause all agents?" });
    await within(dialog).findByText("No API key is active.");
    expect(dialog.textContent).not.toMatch(/\b0 active/);
  });
});
