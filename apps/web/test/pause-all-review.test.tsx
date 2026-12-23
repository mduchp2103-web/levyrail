// Findings of the independent review of IA v2 PR1d at d31a384c: the confirm sheet and every read
// belong to one session, the newest read wins, a lost read keeps what was known, the key count is
// never silently missing, and focus comes back to the top bar.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { RequestTimeout } from "../src/api.js";
import { createFakeAccountApi, type FakeAccountApi } from "../src/fake-account.js";
import type { ApiKey, KillSwitchRequest, KillSwitchStatus } from "../src/planned-account.js";
import { killSwitchChanged, usePauseAll } from "../src/PauseAll.js";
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

const key = (id: string): ApiKey => ({
  id,
  prefix: `lr_test_${id.slice(-8)}`,
  kind: "agent",
  agent_name: "agent",
  scopes: ["actions:write"],
  created_at: "2026-11-30T00:00:00Z",
  revoked_at: null,
});
const state = (on: boolean): KillSwitchStatus => ({
  org: { state: on ? "on" : "off", since: on ? "2026-12-23T10:00:00Z" : null },
  api_keys: [],
  global: { state: "off" },
});

function apis() {
  const fake = (org: string) => {
    const f = createFakeAccountApi([
      {
        orgId: ORG_A,
        user: { id: USER_A, display_name: "Anna" },
        keys: [
          key("00000000-0000-4000-8000-0000000000a1"),
          key("00000000-0000-4000-8000-0000000000a2"),
        ],
        dailyLimit: 1,
        usedToday: 0,
      },
      {
        orgId: ORG_B,
        user: { id: USER_B, display_name: "Ben" },
        keys: [key("00000000-0000-4000-8000-0000000000b1")],
        dailyLimit: 1,
        usedToday: 0,
      },
    ]);
    f.signInAs(org);
    return f;
  };
  return { a: fake(ORG_A), b: fake(ORG_B) };
}

function Harness({
  api,
  who,
  path = "/overview",
}: {
  api: FakeAccountApi;
  who: string;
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

/** A kill switch read the test answers by hand, in any order. */
function manualReads(api: FakeAccountApi) {
  const pending: ((s: KillSwitchStatus | Error) => void)[] = [];
  const wrapped: FakeAccountApi = {
    ...api,
    getKillSwitch: () =>
      new Promise<KillSwitchStatus>((resolve, reject) => {
        pending.push((s) => {
          if (s instanceof Error) reject(s);
          else resolve(s);
        });
      }),
  };
  return { api: wrapped, pending };
}

describe("the confirm sheet belongs to one session", () => {
  it("open under org A, it is gone once the session is org B's, and B's own sheet counts B's keys", async () => {
    const { a, b } = apis();
    const sent: KillSwitchRequest[] = [];
    const bApi: FakeAccountApi = {
      ...b,
      setKillSwitch: (body) => {
        sent.push(body);
        return b.setKillSwitch(body);
      },
    };
    const { rerender } = render(<Harness api={a} who="A" />);
    fireEvent.click(await screen.findByRole("button", { name: "Pause all agents" }));
    await screen.findByText("2 active API keys stop.");
    rerender(<Harness api={bApi} who="B" />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("2 active API keys stop.")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Pause all agents" }));
    const dialog = await screen.findByRole("dialog", { name: "Pause all agents?" });
    await within(dialog).findByText("1 active API key stops.");
    expect(sent).toEqual([]);
  });
});

describe("reads", () => {
  it("an older read that answers last does not undo a newer one", async () => {
    const { a } = apis();
    const { api, pending } = manualReads(a);
    const { rerender } = render(<Harness api={api} who="A" path="/overview" />);
    rerender(<Harness api={api} who="A" path="/approvals" />);
    act(() => {
      killSwitchChanged();
    });
    await waitFor(() => {
      expect(pending.length).toBe(3);
    });
    await act(async () => {
      pending[2]?.(state(true)); // the newest: paused
      await Promise.resolve();
    });
    await screen.findByRole("status");
    await act(async () => {
      pending[1]?.(state(false)); // an older one, late
      pending[0]?.(state(false));
      await Promise.resolve();
    });
    expect(screen.getByRole("status").textContent).toMatch(/^All agents are paused/);
  });

  it("a read of org A that answers after the switch to org B is not shown as B's", async () => {
    const { a, b } = apis();
    const slowA = manualReads(a);
    const { rerender } = render(<Harness api={slowA.api} who="A" />);
    await waitFor(() => {
      expect(slowA.pending.length).toBe(1);
    });
    const bReads = manualReads(b);
    rerender(<Harness api={bReads.api} who="B" />);
    await waitFor(() => {
      expect(bReads.pending.length).toBe(1);
    });
    await act(async () => {
      bReads.pending[0]?.(state(true));
      await Promise.resolve();
    });
    await screen.findByRole("status");
    await act(async () => {
      slowA.pending[0]?.(state(false));
      await Promise.resolve();
    });
    expect(screen.getByRole("status").textContent).toMatch(/^All agents are paused/);
  });

  it("a later read that is lost keeps the paused state already read", async () => {
    const { a } = apis();
    const { api, pending } = manualReads(a);
    render(<Harness api={api} who="A" />);
    await waitFor(() => {
      expect(pending.length).toBe(1);
    });
    await act(async () => {
      pending[0]?.(state(true));
      await Promise.resolve();
    });
    await screen.findByRole("status");
    act(() => {
      killSwitchChanged();
    });
    await act(async () => {
      pending[1]?.(new RequestTimeout());
      await Promise.resolve();
    });
    expect(screen.getByRole("status").textContent).toMatch(/^All agents are paused/);
    expect(screen.getByRole("button", { name: "Resume agents" })).toBeTruthy();
  });
});

describe("the key count", () => {
  it("says it is counting, then that it could not count, when the keys cannot be listed", async () => {
    const { a } = apis();
    let fail: (e: Error) => void = () => undefined;
    const api: FakeAccountApi = {
      ...a,
      listApiKeys: () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    };
    render(<Harness api={api} who="A" />);
    fireEvent.click(await screen.findByRole("button", { name: "Pause all agents" }));
    const dialog = await screen.findByRole("dialog", { name: "Pause all agents?" });
    expect(within(dialog).getByText("Counting the active API keys…")).toBeTruthy();
    await act(async () => {
      fail(new RequestTimeout());
      await Promise.resolve();
    });
    expect(
      await within(dialog).findByText(
        "Could not count the active API keys. Pausing still stops every one of them.",
      ),
    ).toBeTruthy();
  });
});

describe("focus", () => {
  it("after Resume from the banner, focus is on the top bar's button", async () => {
    const { a } = apis();
    await a.setKillSwitch({ scope: "org", state: "on", reason: "before" });
    render(<Harness api={a} who="A" />);
    await screen.findByRole("status");
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    const dialog = await screen.findByRole("dialog", { name: "Resume all agents?" });
    fireEvent.change(within(dialog).getByLabelText("Reason (required)"), {
      target: { value: "fixed" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Resume" }));
    const bar = await screen.findByRole("button", { name: "Pause all agents" });
    await waitFor(() => {
      expect(document.activeElement).toBe(bar);
    });
  });
});
