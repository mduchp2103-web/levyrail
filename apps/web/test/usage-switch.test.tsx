import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import type { KillSwitchRequest } from "../src/planned-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

function setup(
  orgId = ORG_A,
  change: (api: FakeAccountApi) => Partial<FakeAccountApi> = () => ({}),
) {
  const fake = createFakeAccountApi(twoAccounts());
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
const orgSwitch = async () => (await screen.findByTestId("org-switch")).textContent;
const giveReason = (text: string) => {
  fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: text } });
};
const STOP = "Stop all execution for this workspace";

describe("usage (ADR-005 §2.10)", () => {
  it("shows the signed-in org's count for the day", async () => {
    render(<UsageAndSwitch api={setup(ORG_A).api} />);
    const usage = within(screen.getByRole("region", { name: "Usage" }));
    await usage.findByText(/^3 of 100 actions used on 2026-12-01 \(UTC\), plan free\. 97 left/);
    expect(usage.queryByRole("alert")).toBeNull();
  });

  it("says when the quota is used and when it resets", async () => {
    render(<UsageAndSwitch api={setup(ORG_B).api} />);
    const usage = within(screen.getByRole("region", { name: "Usage" }));
    expect((await usage.findByRole("alert")).textContent).toBe(
      "The daily quota is used: new proposals are refused until 2026-12-02T00:00:00.000Z.",
    );
  });

  it("a usage that cannot be read is an error, not zero", async () => {
    const { api } = setup(ORG_A, () => ({ getUsage: () => Promise.reject(new TypeError("x")) }));
    render(<UsageAndSwitch api={api} />);
    const usage = within(screen.getByRole("region", { name: "Usage" }));
    await usage.findByText("Could not load the usage.");
    expect(usage.queryByText(/of \d+ actions/)).toBeNull();
  });
});

describe("org kill switch (ADR-008 §2.5)", () => {
  it("needs a reason; switching on sends scope org with that reason, once, and shows the stored state", async () => {
    const { api, sent, fake } = setup();
    render(<UsageAndSwitch api={api} />);
    expect(await orgSwitch()).toBe("OFF: this workspace runs normally.");
    const stop = screen.getByRole<HTMLButtonElement>("button", { name: STOP });
    expect(stop.disabled).toBe(true);
    giveReason("   ");
    expect(stop.disabled).toBe(true);
    giveReason(" key leaked ");
    fireEvent.click(stop);
    await screen.findByText(/^ON since 2026-12-01T10:00:00/);
    expect(sent).toEqual([{ scope: "org", state: "on", reason: "key leaked" }]);
    expect((await fake.getKillSwitch()).org.state).toBe("on");
    expect(screen.getByRole("button", { name: "Switch off" })).toBeTruthy();
    expect(screen.getByText(/Switching off restores nothing by itself/)).toBeTruthy();
  });

  it("one org's switch does not show for the other org", async () => {
    const { api, fake } = setup();
    render(<UsageAndSwitch api={api} />);
    await orgSwitch();
    giveReason("stop");
    fireEvent.click(screen.getByRole("button", { name: STOP }));
    await screen.findByText(/^ON since/);
    cleanup();
    fake.signInAs(ORG_B);
    render(<UsageAndSwitch api={fake} />);
    expect(await orgSwitch()).toBe("OFF: this workspace runs normally.");
  });

  it("switching off also needs a reason and shows OFF afterwards", async () => {
    const { api, sent, fake } = setup();
    await fake.setKillSwitch({ scope: "org", state: "on", reason: "earlier" });
    render(<UsageAndSwitch api={api} />);
    await screen.findByText(/^ON since/);
    giveReason("rotated the key");
    fireEvent.click(screen.getByRole("button", { name: "Switch off" }));
    await screen.findByText("OFF: this workspace runs normally.");
    expect(sent).toEqual([{ scope: "org", state: "off", reason: "rotated the key" }]);
  });

  it("a change whose answer is lost is not resent and not assumed: the state is read again", async () => {
    const { api, sent } = setup(ORG_A, (real) => ({
      setKillSwitch: async (body) => {
        await real.setKillSwitch(body);
        throw new TypeError("network");
      },
    }));
    render(<UsageAndSwitch api={api} />);
    await orgSwitch();
    giveReason("stop now");
    fireEvent.click(screen.getByRole("button", { name: STOP }));
    await screen.findByText(/^No answer arrived/);
    expect(sent).toHaveLength(1);
    expect(await orgSwitch()).toMatch(/^ON since/);
  });

  it("a refused change says so and shows the switch unchanged", async () => {
    const { api } = setup(ORG_A, (real) => ({
      setKillSwitch: (body) => real.setKillSwitch({ ...body, reason: "" }),
    }));
    render(<UsageAndSwitch api={api} />);
    await orgSwitch();
    giveReason("x");
    fireEvent.click(screen.getByRole("button", { name: STOP }));
    await screen.findByText(/^Give a reason a person can read/);
    expect(await orgSwitch()).toBe("OFF: this workspace runs normally.");
  });

  it("a switch that cannot be read is 'unknown', never shown as off", async () => {
    const { api } = setup(ORG_A, () => ({
      getKillSwitch: () => Promise.reject(new TypeError("x")),
    }));
    render(<UsageAndSwitch api={api} />);
    await screen.findByText(/its state is unknown/);
    expect(screen.queryByTestId("org-switch")).toBeNull();
    expect(screen.queryByRole("button", { name: STOP })).toBeNull();
  });

  it("the global switch is shown as on, with no reason", async () => {
    const { api, fake } = setup();
    fake.setGlobalSwitch("on");
    render(<UsageAndSwitch api={api} />);
    await screen.findByText("Levyrail has stopped all execution for every workspace.");
    expect(await orgSwitch()).toBe("OFF: this workspace runs normally.");
  });
});
