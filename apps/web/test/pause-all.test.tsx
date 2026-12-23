// IA v2 "Pause all agents" (brief 7857064738 §3, C12's map): a top-bar button and, while the org's
// kill switch is on, a banner with "Resume", on the existing kill switch API (scope "org", with a
// reason). Two orgs: a state read under one session is never shown under another.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ApiProblem, RequestTimeout } from "../src/api.js";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import type { ApiKey, KillSwitchRequest } from "../src/planned-account.js";
import { killSwitchChanged, usePauseAll } from "../src/PauseAll.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

// jsdom has no showModal: the smallest stand-in, as in ui-sheet.test.tsx.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});
afterEach(cleanup);

const key = (id: string, revoked: string | null = null): ApiKey => ({
  id,
  prefix: `lr_test_${id.slice(-8)}`,
  kind: "agent",
  agent_name: `agent-${id.slice(-2)}`,
  scopes: ["actions:write"],
  created_at: "2026-11-30T00:00:00Z",
  revoked_at: revoked,
});

function setup(orgId: string, change: Partial<FakeAccountApi> = {}) {
  const fake = createFakeAccountApi([
    {
      orgId: ORG_A,
      user: { id: USER_A, display_name: "Anna" },
      keys: [
        key("00000000-0000-4000-8000-0000000000a1"),
        key("00000000-0000-4000-8000-0000000000a2"),
        key("00000000-0000-4000-8000-0000000000a3", "2026-11-30T12:00:00Z"),
      ],
      dailyLimit: 100,
      usedToday: 0,
    },
    {
      orgId: ORG_B,
      user: { id: USER_B, display_name: "Ben" },
      keys: [key("00000000-0000-4000-8000-0000000000b1")],
      dailyLimit: 100,
      usedToday: 0,
    },
  ]);
  fake.signInAs(orgId);
  const sent: KillSwitchRequest[] = [];
  const api: FakeAccountApi = {
    ...fake,
    setKillSwitch: (body) => {
      sent.push(body);
      return fake.setKillSwitch(body);
    },
    ...change,
  };
  return { fake, api, sent };
}

function Harness({
  api,
  who,
  path = "/overview",
}: {
  api: FakeAccountApi;
  who: string | null;
  path?: string;
}) {
  const { button, banner, dialog } = usePauseAll(api, path, who);
  return (
    <>
      <header>{button}</header>
      <main>
        {banner}
        {dialog}
      </main>
    </>
  );
}

const pauseButton = () => screen.findByRole("button", { name: "Pause all agents" });

async function pause(reason = "incident 42") {
  fireEvent.click(await pauseButton());
  const dialog = await screen.findByRole("dialog", { name: "Pause all agents?" });
  fireEvent.change(within(dialog).getByLabelText("Reason (required)"), {
    target: { value: reason },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Pause all agents" }));
  return dialog;
}

describe.each([
  ["A", ORG_A, 2],
  ["B", ORG_B, 1],
] as const)("org %s", (_, org, live) => {
  it("pausing names the active keys that stop, sends the org switch with the reason, then shows the banner", async () => {
    const { api, sent } = setup(org);
    render(<Harness api={api} who={`${org}:u`} />);
    fireEvent.click(await pauseButton());
    const dialog = await screen.findByRole("dialog", { name: "Pause all agents?" });
    await within(dialog).findByText(
      live === 1 ? "1 active API key stops." : `${String(live)} active API keys stop.`,
    );
    fireEvent.change(within(dialog).getByLabelText("Reason (required)"), {
      target: { value: " incident 42 " },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Pause all agents" }));
    const banner = await screen.findByRole("status");
    expect(banner.textContent).toMatch(/^All agents are paused/);
    expect(sent).toEqual([{ scope: "org", state: "on", reason: "incident 42" }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Resume agents" })).toBeTruthy();
  });

  it("the banner's Resume turns the org switch off, and the banner goes", async () => {
    const { api, fake, sent } = setup(org);
    await fake.setKillSwitch({ scope: "org", state: "on", reason: "before" });
    render(<Harness api={api} who={`${org}:u`} />);
    await screen.findByRole("status");
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    const dialog = await screen.findByRole("dialog", { name: "Resume all agents?" });
    fireEvent.change(within(dialog).getByLabelText("Reason (required)"), {
      target: { value: "fixed" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Resume" }));
    await waitFor(() => {
      expect(screen.queryByRole("status")).toBeNull();
    });
    expect(sent).toEqual([{ scope: "org", state: "off", reason: "fixed" }]);
    expect(await pauseButton()).toBeTruthy();
  });
});

describe("what is not known is not claimed", () => {
  it("no session: nothing is drawn and nothing is read", () => {
    let reads = 0;
    const { api } = setup(ORG_A, {
      getKillSwitch: () => {
        reads += 1;
        return Promise.reject(new Error("unused"));
      },
    });
    const { container } = render(<Harness api={api} who={null} />);
    expect(container.textContent).toBe("");
    expect(reads).toBe(0);
  });

  it("a read that fails shows no banner; pausing stays one press away", async () => {
    const { api } = setup(ORG_A, { getKillSwitch: () => Promise.reject(new RequestTimeout()) });
    render(<Harness api={api} who="a" />);
    expect(await pauseButton()).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("no clear answer to the change: it says so, keeps the dialog, and reads the state again", async () => {
    let reads = 0;
    const base = setup(ORG_A);
    const { api } = setup(ORG_A, {
      getKillSwitch: () => {
        reads += 1;
        return base.fake.getKillSwitch();
      },
      setKillSwitch: () => Promise.reject(new RequestTimeout()),
    });
    render(<Harness api={api} who="a" />);
    const dialog = await pause();
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(
      /^No clear answer arrived, so the agents may or may not be paused/,
    );
    await waitFor(() => {
      expect(reads).toBe(2);
    });
  });

  it("a refusal says nothing was changed, with its code", async () => {
    const { api } = setup(ORG_A, {
      setKillSwitch: () => Promise.reject(new ApiProblem({ status: 403, code: "forbidden" })),
    });
    render(<Harness api={api} who="a" />);
    const dialog = await pause();
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Nothing was changed (forbidden).",
    );
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("two sessions in one tab", () => {
  it("org A's paused state is never shown once the session is org B's, even if A's read answers late", async () => {
    let release: () => void = () => undefined;
    const a = setup(ORG_A);
    await a.fake.setKillSwitch({ scope: "org", state: "on", reason: "A only" });
    const late = setup(ORG_A, {
      getKillSwitch: () =>
        new Promise((resolve) => {
          release = () => {
            resolve(a.fake.getKillSwitch());
          };
        }),
    });
    const b = setup(ORG_B);
    const { rerender } = render(<Harness api={late.api} who="A" />);
    rerender(<Harness api={b.api} who="B" />);
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(await pauseButton()).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("org A's paused state, already read, goes at once when the session becomes org B's, before B's read answers", async () => {
    const a = setup(ORG_A);
    await a.fake.setKillSwitch({ scope: "org", state: "on", reason: "A only" });
    const b = setup(ORG_B, { getKillSwitch: () => new Promise(() => undefined) });
    const { rerender } = render(<Harness api={a.api} who="A" />);
    await screen.findByRole("status");
    rerender(<Harness api={b.api} who="B" />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: "Pause all agents" })).toBeTruthy();
  });

  it("a change made elsewhere (the usage page) is read again", async () => {
    const { api, fake } = setup(ORG_A);
    render(<Harness api={api} who="a" />);
    await pauseButton();
    await fake.setKillSwitch({ scope: "org", state: "on", reason: "from the usage page" });
    act(() => {
      killSwitchChanged();
    });
    expect((await screen.findByRole("status")).textContent).toMatch(/^All agents are paused/);
  });
});
