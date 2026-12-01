import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import {
  createFakeAccountApi,
  type FakeAccount,
  type FakeAccountApi,
} from "../src/fake-account.js";
import type { ApiKey, KillSwitchRequest } from "../src/planned-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

afterEach(cleanup);

const KEY_A1 = "00000000-0000-4000-8000-0000000000a1";
const KEY_A2 = "00000000-0000-4000-8000-0000000000a2";
const KEY_A_OLD = "00000000-0000-4000-8000-0000000000a3";
const KEY_B1 = "00000000-0000-4000-8000-0000000000b1";

const key = (id: string, prefix: string, over: Partial<ApiKey> = {}): ApiKey => ({
  id,
  prefix,
  kind: "agent",
  agent_name: `agent-${prefix.slice(-2)}`,
  scopes: ["actions:write", "actions:read", "receipts:read"],
  created_at: "2026-11-30T00:00:00Z",
  revoked_at: null,
  ...over,
});
/** Two orgs, each with keys of its own; A also has a revoked key. */
function accounts(): FakeAccount[] {
  return [
    {
      orgId: ORG_A,
      user: { id: USER_A, display_name: "Anna" },
      keys: [
        key(KEY_A1, "lr_test_aaaaaa01"),
        key(KEY_A2, "lr_test_aaaaaa02"),
        key(KEY_A_OLD, "lr_test_aaaaaa03", { revoked_at: "2026-11-30T12:00:00Z" }),
      ],
      dailyLimit: 100,
      usedToday: 3,
    },
    {
      orgId: ORG_B,
      user: { id: USER_B, display_name: "Ben" },
      keys: [key(KEY_B1, "lr_test_bbbbbb01")],
      dailyLimit: 100,
      usedToday: 0,
    },
  ];
}
function setup(
  orgId = ORG_A,
  change: (api: FakeAccountApi) => Partial<FakeAccountApi> = () => ({}),
) {
  const fake = createFakeAccountApi(accounts());
  fake.signInAs(orgId);
  const sent: KillSwitchRequest[] = [];
  const api: FakeAccountApi = {
    ...fake,
    setKillSwitch: (body) => {
      sent.push(body);
      return fake.setKillSwitch(body);
    },
  };
  return { fake, sent, api: { ...api, ...change(api) } };
}
const keySelect = () => screen.findByLabelText<HTMLSelectElement>("Key");
const optionTexts = (select: HTMLSelectElement) =>
  [...select.options].map((o) => o.textContent.replace(/\s+/g, " "));
const giveReason = (text: string) => {
  fireEvent.change(screen.getByLabelText(/^Why this key/), { target: { value: text } });
};
const KEY_ON = "Switch this key on: refuse its proposals and tokens";

describe("the switch of one key (api-spec §4.6)", () => {
  it("offers the keys of the signed-in org only, and not a revoked one", async () => {
    render(<UsageAndSwitch api={setup(ORG_A).api} />);
    expect(optionTexts(await keySelect())).toEqual([
      "lr_test_aaaaaa01 (agent-01): switch off",
      "lr_test_aaaaaa02 (agent-02): switch off",
    ]);
    cleanup();
    render(<UsageAndSwitch api={setup(ORG_B).api} />);
    expect(optionTexts(await keySelect())).toEqual(["lr_test_bbbbbb01 (agent-01): switch off"]);
  });

  it("switches the chosen key on with the reason typed, and says the workspace is still not clear", async () => {
    const { api, sent } = setup(ORG_A);
    render(<UsageAndSwitch api={api} />);
    fireEvent.change(await keySelect(), { target: { value: KEY_A2 } });
    giveReason("  leaked in a log  ");
    fireEvent.click(screen.getByRole("button", { name: KEY_ON }));
    await screen.findByText(new RegExp(`^Key ${KEY_A2}: switch on since`));
    expect(sent).toEqual([
      { scope: "api_key", api_key_id: KEY_A2, state: "on", reason: "leaked in a log" },
    ]);
    expect((await screen.findByTestId("org-switch")).textContent).toMatch(
      /^Workspace switch OFF, but another switch/,
    );
    expect(screen.queryByText(new RegExp(`^Key ${KEY_A1}`))).toBeNull();
  });

  it("a key whose switch is on is offered to switch off, and the other key is unaffected", async () => {
    const { api, fake, sent } = setup(ORG_A);
    await fake.setKillSwitch({ scope: "api_key", api_key_id: KEY_A1, state: "on", reason: "x" });
    sent.length = 0;
    render(<UsageAndSwitch api={api} />);
    const select = await keySelect();
    expect(select.value).toBe(KEY_A1);
    expect(optionTexts(select)[0]).toBe("lr_test_aaaaaa01 (agent-01): switch on");
    giveReason("fixed");
    fireEvent.click(screen.getByRole("button", { name: "Switch this key off" }));
    await screen.findByText(new RegExp(`^Key ${KEY_A1}: switch off since`));
    expect(sent).toEqual([{ scope: "api_key", api_key_id: KEY_A1, state: "off", reason: "fixed" }]);
    expect(optionTexts(await keySelect())[1]).toBe("lr_test_aaaaaa02 (agent-02): switch off");
  });

  it("a revoked key is offered only while its switch is still on", async () => {
    const { api, fake } = setup(ORG_A);
    await fake.setKillSwitch({ scope: "api_key", api_key_id: KEY_A_OLD, state: "on", reason: "x" });
    render(<UsageAndSwitch api={api} />);
    expect(optionTexts(await keySelect())).toContain(
      "lr_test_aaaaaa03 (agent-03, revoked): switch on",
    );
  });

  it("the button needs a reason a person can read", async () => {
    render(<UsageAndSwitch api={setup(ORG_A).api} />);
    await keySelect();
    const button = screen.getByRole("button", { name: KEY_ON });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    giveReason("   ");
    expect((button as HTMLButtonElement).disabled).toBe(true);
    giveReason("leak");
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it("after a lost answer the page does not claim the key switch was not changed, and shows the server's state", async () => {
    const { api } = setup(ORG_A, (real) => ({
      setKillSwitch: async (body) => {
        await real.setKillSwitch(body);
        throw new ApiProblem({ status: 503, code: "service_unavailable" });
      },
    }));
    render(<UsageAndSwitch api={api} />);
    await keySelect();
    giveReason("leak");
    fireEvent.click(screen.getByRole("button", { name: KEY_ON }));
    await screen.findByText(/may or may not have changed/);
    expect(document.body.textContent).not.toMatch(/was not changed/);
    await screen.findByText(new RegExp(`^Key ${KEY_A1}: switch on since`));
  });

  it("a definite refusal says so with the server's code and leaves the key off", async () => {
    const { api } = setup(ORG_A, () => ({
      setKillSwitch: () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
    }));
    render(<UsageAndSwitch api={api} />);
    await keySelect();
    giveReason("leak");
    fireEvent.click(screen.getByRole("button", { name: KEY_ON }));
    await screen.findByText("The switch was not changed (not_found).");
    expect(optionTexts(await keySelect())[0]).toBe("lr_test_aaaaaa01 (agent-01): switch off");
  });

  it("a key list that cannot be read is an error, not an empty list", async () => {
    const { api } = setup(ORG_A, () => ({
      listApiKeys: () => Promise.reject(new TypeError("x")),
    }));
    render(<UsageAndSwitch api={api} />);
    await screen.findByText("Could not list the keys, so no key can be switched from here.");
    expect(screen.queryByLabelText("Key")).toBeNull();
    expect(screen.queryByText("No key to switch.")).toBeNull();
  });

  it("an org without a key is told there is none to switch", async () => {
    const [first] = accounts();
    const fake = createFakeAccountApi(first === undefined ? [] : [{ ...first, keys: [] }]);
    fake.signInAs(ORG_A);
    render(<UsageAndSwitch api={fake} />);
    await screen.findByText("No key to switch.");
  });
});
