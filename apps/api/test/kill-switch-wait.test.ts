// LEV-012 (#542 item 2, step 2; docs/lev-012/spec.md §5.1): the setter of POST /v1/kill-switch
// waits by the route's own request budget (`killSwitchBudgetMs`), not by the ordinary one. With
// the start-up configuration that is the configured wait in full — longer than an ordinary
// request lives — and the route's own `kill_switch_busy` still comes before the budget ends.
// The database layer is replaced (as in kill-switch-busy.test.ts) so the wait can be seen; two
// tenants, each with its own person.
import { KillSwitchBusy, setKillSwitch } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KILL_SWITCH_MARGIN_MS, killSwitchBudgetMs } from "../src/deps.js";
import { createApp } from "../src/index.js";
import { PEPPER, T0, call, setupActions } from "./actions-harness.js";

vi.mock("@levyrail/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@levyrail/db")>();
  return { ...actual, setKillSwitch: vi.fn() };
});

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
  vi.mocked(setKillSwitch).mockReset();
});
afterEach(async () => {
  await t.client.close();
});

const app = (over: { timeoutMs?: number; killSwitchWaitMs?: number } = {}) =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    cmsReader: t.cms,
    now: () => T0,
    logger: { error: () => undefined },
    ...over,
  });
const post = async (a: ReturnType<typeof app>, k: "A" | "B" = "A") =>
  call(
    a,
    "POST",
    "/v1/kill-switch",
    await t.key(t[k].org, ["kill_switch:write"], { userId: t[k].user }),
    { scope: "org", state: "on", reason: "x" },
  );
const waits = () => vi.mocked(setKillSwitch).mock.calls.map((c) => [c[1], c[2].waitMs]);

describe("the setter's wait follows the route's own budget", () => {
  it("at the start-up defaults the setter waits the full 20 s, 2 s inside the 22 s budget, for each tenant", async () => {
    vi.mocked(setKillSwitch).mockResolvedValue(null);
    const defaults = { timeoutMs: 10_000, killSwitchWaitMs: 20_000 };
    await post(app(defaults), "A");
    await post(app(defaults), "B");
    expect(waits()).toEqual([
      [t.A.org, 20_000],
      [t.B.org, 20_000],
    ]);
    expect(killSwitchBudgetMs(defaults) - 20_000).toBe(KILL_SWITCH_MARGIN_MS);
  });

  it("a configured wait is never cut by a shorter ordinary budget, and never longer than configured", async () => {
    vi.mocked(setKillSwitch).mockResolvedValue(null);
    await post(app({ timeoutMs: 1_500, killSwitchWaitMs: 20_000 }));
    await post(app({ timeoutMs: 60_000, killSwitchWaitMs: 20_000 }));
    await post(app({ timeoutMs: 10_000, killSwitchWaitMs: 700 }));
    expect(waits().map((w) => w[1])).toEqual([20_000, 20_000, 700]);
  });

  it("without a configured wait the floor is 500 ms, however small the ordinary budget", async () => {
    vi.mocked(setKillSwitch).mockResolvedValue(null);
    await post(app({ timeoutMs: 1_500 }));
    await post(app({ timeoutMs: 2_400 }));
    await post(app({ timeoutMs: 3_000 }));
    expect(waits().map((w) => w[1])).toEqual([500, 500, 1_000]);
  });

  it("a setter that waits past the ordinary budget still answers kill_switch_busy, not the anonymous time-out", async () => {
    // Scaled down: ordinary budget 100 ms, configured wait 400 ms (so the route's budget is
    // 2.4 s). The setter holds for the wait it was given, then finds the locks still taken.
    vi.mocked(setKillSwitch).mockImplementation(async (_db, _org, input) => {
      await new Promise((resolve) => setTimeout(resolve, input.waitMs));
      throw new KillSwitchBusy("busy");
    });
    const started = Date.now();
    const res = await post(app({ timeoutMs: 100, killSwitchWaitMs: 400 }), "B");
    const elapsed = Date.now() - started;
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "kill_switch_busy", retryable: true });
    expect(waits()).toEqual([[t.B.org, 400]]);
    // Longer than the ordinary budget; the busy answer itself shows the route's budget had not
    // ended (the time-out's answer has another code).
    expect(elapsed).toBeGreaterThanOrEqual(390);
  });
});
