// R10-F6, second part (C12's nit on #2766, C9's words 8149576077): the kill switch's status lines,
// "on" buttons and announcements now speak of pausing and resuming agents, as the top bar does,
// not of a switch being ON or OFF. "Agents not paused" does not claim that any agent runs. A
// revoked key whose switch is still on says it stays revoked. Two workspaces.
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
const KEY_A_OLD = "00000000-0000-4000-8000-0000000000a2";
const KEY_B_OLD = "00000000-0000-4000-8000-0000000000b2";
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
      keys: [
        key(KEY_A, "lr_test_aaaaaa01"),
        { ...key(KEY_A_OLD, "lr_test_aaaaaa02"), revoked_at: "2026-12-01T00:00:00Z" },
      ],
      dailyLimit: 100,
      usedToday: 0,
    },
    {
      orgId: ORG_B,
      user: { id: USER_B, display_name: "Ben" },
      keys: [
        key(KEY_B, "lr_test_bbbbbb01"),
        { ...key(KEY_B_OLD, "lr_test_bbbbbb02"), revoked_at: "2026-12-01T00:00:00Z" },
      ],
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

const live = () => screen.getAllByRole("status").map((n) => n.textContent);
const OLD = /switch (ON|OFF)|is now (ON|OFF)|^Switch|Switching/;

describe.each([
  ["a", ORG_A, KEY_A, KEY_A_OLD, "agent-01"],
  ["b", ORG_B, KEY_B, KEY_B_OLD, "agent-01"],
])("the kill switch's words (workspace %s)", (_o, org, keyId, oldKeyId, agent) => {
  it("not paused: says so without claiming agents run, and offers to pause", async () => {
    const { api, sent } = await setup(org, { scope: "org", state: "off", reason: "x" });
    render(<UsageAndSwitch api={api} />);
    expect((await screen.findByTestId("org-switch")).textContent).toBe("Agents not paused.");
    expect(screen.getByText(/^Pausing makes Levyrail refuse every new proposal/)).toBeTruthy();
    screen.getByRole("button", { name: "Pause this key" });
    fireEvent.change(screen.getByLabelText(/^Reason \(required/), { target: { value: "stop" } });
    fireEvent.click(screen.getByRole("button", { name: "Pause all agents" }));
    await screen.findByText(/^Agents paused since \d{1,2} [A-Z][a-z]{2} \d{4}, \d\d:\d\d UTC:/);
    expect(live()).toContain("All agents are now paused.");
    expect(screen.getByText(/^Resuming restores nothing by itself/)).toBeTruthy();
    expect(sent).toEqual([{ scope: "org", state: "on", reason: "stop" }]);
    for (const b of screen.getAllByRole("button")) expect(b.textContent).not.toMatch(OLD);
    expect(screen.getByTestId("org-switch").textContent).not.toMatch(OLD);
  });

  it("resuming says the agents are no longer paused", async () => {
    const { api } = await setup(org, { scope: "org", state: "on", reason: "x" });
    render(<UsageAndSwitch api={api} />);
    fireEvent.change(await screen.findByLabelText(/^Reason \(required/), {
      target: { value: "fixed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Resume agents" }));
    expect((await screen.findByTestId("org-switch")).textContent).toBe("Agents not paused.");
    expect(live()).toContain("Agents are no longer paused.");
  });

  it("a key's pause and resume are announced by the key's name", async () => {
    const { api, sent } = await setup(org, { scope: "org", state: "off", reason: "x" });
    render(<UsageAndSwitch api={api} />);
    fireEvent.change(await screen.findByLabelText(/^Why this key/), { target: { value: "k" } });
    fireEvent.click(screen.getByRole("button", { name: "Pause this key" }));
    await screen.findByText(
      "Agents not paused here, but another pause above or below still applies.",
    );
    expect(live()).toContain(`${agent} is now paused.`);
    fireEvent.change(screen.getByLabelText(/^Why this key/), { target: { value: "k2" } });
    fireEvent.click(screen.getByRole("button", { name: "Resume this key" }));
    await screen.findByText("Agents not paused.");
    expect(live()).toContain(`${agent} is no longer paused.`);
    expect(sent.map((r) => r.state)).toEqual(["on", "off"]);
    expect(sent.every((r) => r.scope === "api_key" && r.api_key_id === keyId)).toBe(true);
  });

  it("a revoked key whose switch is still on says it stays revoked", async () => {
    const { api } = await setup(org, {
      scope: "api_key",
      api_key_id: oldKeyId,
      state: "on",
      reason: "x",
    });
    render(<UsageAndSwitch api={api} />);
    fireEvent.change(await screen.findByLabelText(/^Choose a key|^Key/), {
      target: { value: oldKeyId },
    });
    await screen.findByRole("button", { name: "Resume this key (it stays revoked)" });
  });
});

describe.each([
  ["a", ORG_A, KEY_A],
  ["b", ORG_B, KEY_B],
])("the rest of the card (C12 on the second part, workspace %s)", (_o, org, keyId) => {
  it("the heading, the key's line and the picker speak of pausing", async () => {
    const { api } = await setup(org, {
      scope: "api_key",
      api_key_id: keyId,
      state: "on",
      reason: "x",
    });
    render(<UsageAndSwitch api={api} />);
    await screen.findByRole("heading", { name: "Pause one key" });
    expect(
      screen.getByText(/^Pausing one key refuses new proposals and execution tokens/),
    ).toBeTruthy();
    expect(screen.getByText(new RegExp(`^Key ${keyId}: paused since`))).toBeTruthy();
    const options = Array.from(screen.getAllByRole("option")).map((o) => o.textContent);
    expect(options[0]).toMatch(/\): paused$/);
    expect(options.slice(1).every((t) => t.endsWith("): not paused"))).toBe(true);
    expect(document.body.textContent).not.toMatch(/Switch one key|: switch (on|off)|Turned on/);
  });
});
