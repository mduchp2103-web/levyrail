// R10-F6 (C12, round 3): on Settings › General the button that resumes the agents said only
// "Switch off", and the key's "Switch this key off", so a person who wanted the agents stopped
// pressed it and started them again. They now say what they do, as the top bar does: "Resume
// agents" and "Resume this key". The "on" buttons keep their words. Two workspaces.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFakeAccountApi,
  type FakeAccount,
  type FakeAccountApi,
} from "../src/fake-account.js";
import type { ApiKey, KillSwitchRequest } from "../src/planned-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

afterEach(cleanup);

const KEY_A = "00000000-0000-4000-8000-0000000000a1";
const KEY_B = "00000000-0000-4000-8000-0000000000b1";
const key = (id: string, prefix: string): ApiKey => ({
  id,
  prefix,
  kind: "agent",
  agent_name: `agent-${prefix.slice(-2)}`,
  scopes: ["actions:write"],
  created_at: "2026-11-30T00:00:00Z",
  revoked_at: null,
});
function accounts(): FakeAccount[] {
  return [
    {
      orgId: ORG_A,
      user: { id: USER_A, display_name: "Anna" },
      keys: [key(KEY_A, "lr_test_aaaaaa01")],
      dailyLimit: 100,
      usedToday: 0,
    },
    {
      orgId: ORG_B,
      user: { id: USER_B, display_name: "Ben" },
      keys: [key(KEY_B, "lr_test_bbbbbb01")],
      dailyLimit: 100,
      usedToday: 0,
    },
  ];
}
async function setup(orgId: string, on: KillSwitchRequest) {
  const fake = createFakeAccountApi(accounts());
  fake.signInAs(orgId);
  await fake.setKillSwitch(on);
  const sent: KillSwitchRequest[] = [];
  const api: FakeAccountApi = {
    ...fake,
    setKillSwitch: (body) => {
      sent.push(body);
      return fake.setKillSwitch(body);
    },
  };
  return { api, sent };
}

describe.each([
  ["a", ORG_A, KEY_A],
  ["b", ORG_B, KEY_B],
])("the switch's resume buttons (workspace %s)", (_o, org, keyId) => {
  it("with the workspace switch on, the button that turns it off says it resumes the agents", async () => {
    const { api, sent } = await setup(org, { scope: "org", state: "on", reason: "x" });
    render(<UsageAndSwitch api={api} />);
    const resume = await screen.findByRole("button", { name: "Resume agents" });
    expect(screen.queryByRole("button", { name: "Switch off" })).toBeNull();
    fireEvent.change(screen.getByLabelText(/^Reason \(required/), { target: { value: "fixed" } });
    fireEvent.click(resume);
    await screen.findByText("Workspace switch OFF.");
    expect(sent).toEqual([{ scope: "org", state: "off", reason: "fixed" }]);
  });

  it("with a key's switch on, its button says it resumes that key", async () => {
    const { api, sent } = await setup(org, {
      scope: "api_key",
      api_key_id: keyId,
      state: "on",
      reason: "x",
    });
    render(<UsageAndSwitch api={api} />);
    const resume = await screen.findByRole("button", { name: "Resume this key" });
    expect(screen.queryByRole("button", { name: "Switch this key off" })).toBeNull();
    fireEvent.change(screen.getByLabelText(/^Why this key/), { target: { value: "fixed" } });
    fireEvent.click(resume);
    await screen.findByText(new RegExp(`^Key ${keyId}: switch off since`));
    expect(sent).toEqual([{ scope: "api_key", api_key_id: keyId, state: "off", reason: "fixed" }]);
  });

  it("the buttons that stop keep their words", async () => {
    const { api } = await setup(org, { scope: "org", state: "off", reason: "x" });
    render(<UsageAndSwitch api={api} />);
    await screen.findByRole("button", { name: "Switch on: refuse new proposals and tokens" });
    screen.getByRole("button", { name: "Switch this key on: refuse its proposals and tokens" });
  });
});
