import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import type { KillSwitchRequest } from "../src/planned-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { KEY_B, twoAccounts } from "./fixtures-account.js";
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
const STOP = "Switch on: refuse new proposals and tokens";
const OFF = "Workspace switch OFF.";

describe("usage (ADR-005 §2.10)", () => {
  it("shows the signed-in org's count for the day", async () => {
    render(<UsageAndSwitch api={setup(ORG_A).api} />);
    const usage = within(screen.getByRole("region", { name: "Usage" }));
    await usage.findByText(/^3 of 100 actions used on 2026-12-01 \(UTC\), Free plan\. 97 left/);
    expect(usage.queryByRole("alert")).toBeNull();
  });

  it("says when the quota is used and when it resets", async () => {
    render(<UsageAndSwitch api={setup(ORG_B).api} />);
    const usage = within(screen.getByRole("region", { name: "Usage" }));
    expect((await usage.findByRole("alert")).textContent).toBe(
      "The daily quota is used: new proposals are refused until 2 Dec 2026, 00:00 UTC.",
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
    expect(await orgSwitch()).toBe(OFF);
    const stop = screen.getByRole<HTMLButtonElement>("button", { name: STOP });
    expect(stop.getAttribute("aria-disabled")).toBe("true");
    giveReason("   ");
    expect(stop.getAttribute("aria-disabled")).toBe("true");
    giveReason(" key leaked ");
    fireEvent.click(stop);
    await screen.findByText(/^Workspace switch ON since 1 Dec 2026, 10:00 UTC/);
    expect(sent).toEqual([{ scope: "org", state: "on", reason: "key leaked" }]);
    expect((await fake.getKillSwitch()).org.state).toBe("on");
    expect(screen.getByRole("button", { name: "Resume agents" })).toBeTruthy();
    expect(screen.getByText(/Switching off restores nothing by itself/)).toBeTruthy();
  });

  it("one org's switch does not show for the other org", async () => {
    const { api, fake } = setup();
    render(<UsageAndSwitch api={api} />);
    await orgSwitch();
    giveReason("stop");
    fireEvent.click(screen.getByRole("button", { name: STOP }));
    await screen.findByText(/^Workspace switch ON since/);
    cleanup();
    fake.signInAs(ORG_B);
    render(<UsageAndSwitch api={fake} />);
    expect(await orgSwitch()).toBe(OFF);
  });

  it("switching off also needs a reason and shows OFF afterwards", async () => {
    const { api, sent, fake } = setup();
    await fake.setKillSwitch({ scope: "org", state: "on", reason: "earlier" });
    render(<UsageAndSwitch api={api} />);
    await screen.findByText(/^Workspace switch ON since/);
    giveReason("rotated the key");
    fireEvent.click(screen.getByRole("button", { name: "Resume agents" }));
    await screen.findByText(OFF);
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
    await screen.findByText(/^No clear answer arrived/);
    expect(sent).toHaveLength(1);
    expect(await orgSwitch()).toMatch(/^Workspace switch ON since/);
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
    expect(await orgSwitch()).toBe(OFF);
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

  it("the global switch is shown as on, with no reason, and the workspace is not said to run normally", async () => {
    const { api, fake } = setup();
    fake.setGlobalSwitch("on");
    render(<UsageAndSwitch api={api} />);
    await screen.findByText(/^Levyrail's system-wide switch is ON/);
    expect(await orgSwitch()).toBe(
      "Workspace switch OFF, but another switch above or below still applies.",
    );
  });

  it("a key switch that is on is listed, and the workspace is not said to accept everything", async () => {
    const { api, fake } = setup(ORG_B);
    await fake.setKillSwitch({ scope: "api_key", api_key_id: KEY_B, state: "on", reason: "leak" });
    render(<UsageAndSwitch api={api} />);
    expect(await orgSwitch()).toMatch(/^Workspace switch OFF, but another switch/);
    expect(screen.getByText(new RegExp(`^Key ${KEY_B}: switch on since`))).toBeTruthy();
  });

  it.each([
    ["a 503", () => new ApiProblem({ status: 503, code: "service_unavailable" })],
    ["a proxy's page", () => new ApiProblem({ status: 502, code: "unknown" })],
    ["a 2xx that is not JSON", () => new ApiProblem({ status: 201, code: "invalid_response" })],
  ])("after %s the page does not claim the switch was not changed", async (_, failure) => {
    const { api, sent } = setup(ORG_A, (real) => ({
      setKillSwitch: async (body) => {
        await real.setKillSwitch(body);
        throw failure();
      },
    }));
    render(<UsageAndSwitch api={api} />);
    await orgSwitch();
    giveReason("stop");
    fireEvent.click(screen.getByRole("button", { name: STOP }));
    await screen.findByText(/may or may not have changed/);
    expect(document.body.textContent).not.toMatch(/was not changed/);
    expect(await orgSwitch()).toMatch(/^Workspace switch ON since/);
    expect(sent).toHaveLength(1);
  });

  it("a definite refusal says the switch was not changed, with the server's code", async () => {
    const { api } = setup(ORG_A, () => ({
      setKillSwitch: () => Promise.reject(new ApiProblem({ status: 403, code: "forbidden_scope" })),
    }));
    render(<UsageAndSwitch api={api} />);
    await orgSwitch();
    giveReason("stop");
    fireEvent.click(screen.getByRole("button", { name: STOP }));
    await screen.findByText("The switch was not changed (forbidden_scope).");
    expect(await orgSwitch()).toBe(OFF);
  });

  it("while a change is in flight neither the old state nor a second button is on the screen", async () => {
    let finish: () => void = () => undefined;
    const { api, sent } = setup(ORG_A, (real) => ({
      setKillSwitch: async (body) => {
        await new Promise<void>((resolve) => (finish = resolve));
        return real.setKillSwitch(body);
      },
    }));
    render(<UsageAndSwitch api={api} />);
    await orgSwitch();
    giveReason("stop");
    fireEvent.click(screen.getByRole("button", { name: STOP }));
    await screen.findByText("Reading the switch…");
    expect(screen.queryByTestId("org-switch")).toBeNull();
    expect(screen.queryByRole("button", { name: STOP })).toBeNull();
    finish();
    await screen.findByText(/^Workspace switch ON since/);
    expect(sent).toHaveLength(1);
  });
});
