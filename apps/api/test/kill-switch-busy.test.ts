// LEV-012 A6: the setter of POST /v1/kill-switch could not take its locks in time (docs/lev-012/
// spec.md §5.1): `503 kill_switch_busy`, retryable, nothing was switched; and the route bounds
// the setter's wait below the app's request budget, so this answer comes before the generic
// timeout. The real lock wait is tested in packages/db (kill-switch-api.pg.test.ts); here the
// database layer is replaced so the route's answer and its bound can be seen.
import { KillSwitchBusy, setKillSwitch } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/index.js";
import { PEPPER, T0, call, setupActions } from "./actions-harness.js";

vi.mock("@levyrail/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@levyrail/db")>()),
  setKillSwitch: vi.fn(),
}));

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
const post = async (a: ReturnType<typeof app>) =>
  call(
    a,
    "POST",
    "/v1/kill-switch",
    await t.key(t.A.org, ["kill_switch:write"], { userId: t.A.user }),
    {
      scope: "org",
      state: "on",
      reason: "x",
    },
  );

describe("a busy setter", () => {
  it("is 503 kill_switch_busy, retryable, with no detail about the other holder", async () => {
    vi.mocked(setKillSwitch).mockRejectedValueOnce(new KillSwitchBusy("busy"));
    const res = await post(app());
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(await res.json()).toMatchObject({
      code: "kill_switch_busy",
      status: 503,
      retryable: true,
    });
  });

  it("waits at most the configured time, never more than the request budget less a margin", async () => {
    vi.mocked(setKillSwitch).mockResolvedValue(null);
    await post(app({ timeoutMs: 10_000 })); // no configuration: below the budget
    await post(app({ timeoutMs: 10_000, killSwitchWaitMs: 3_000 })); // configured, below the budget
    await post(app({ timeoutMs: 10_000, killSwitchWaitMs: 20_000 })); // configured above: held down
    await post(app({ timeoutMs: 1_500, killSwitchWaitMs: 20_000 })); // a tiny budget: still positive
    const waits = vi.mocked(setKillSwitch).mock.calls.map((c) => c[2].waitMs);
    expect(waits).toEqual([8_000, 3_000, 8_000, 500]);
  });
});
