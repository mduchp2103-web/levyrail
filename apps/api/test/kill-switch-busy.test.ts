// LEV-012 A6: the setter of POST /v1/kill-switch could not take its locks in time (docs/lev-012/
// spec.md §5.1): `503 kill_switch_busy`, retryable, nothing was switched; and the route bounds
// the setter's wait below the app's request budget, so this answer comes before the generic
// timeout. The real lock wait is tested in packages/db (kill-switch-api.pg.test.ts); here the
// database layer is replaced so the route's answer and its bound can be seen.
import { ActionError, KillSwitchBusy, setKillSwitch, verifyApiKey } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/index.js";
import { PEPPER, T0, call, setupActions } from "./actions-harness.js";

vi.mock("@levyrail/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@levyrail/db")>();
  return { ...actual, setKillSwitch: vi.fn(), verifyApiKey: vi.fn(actual.verifyApiKey) };
});

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
  vi.mocked(setKillSwitch).mockReset();
  vi.mocked(verifyApiKey).mockClear();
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
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ code: "kill_switch_busy", status: 503, retryable: true });
    expect(body.detail).toBeUndefined();
  });

  it("waits at most the configured time, never more than the request budget less a margin", async () => {
    vi.mocked(setKillSwitch).mockResolvedValue(null);
    await post(app({ timeoutMs: 10_000 })); // no configuration: below the budget
    await post(app({ timeoutMs: 10_000, killSwitchWaitMs: 3_000 })); // configured, below the budget
    await post(app({ timeoutMs: 10_000, killSwitchWaitMs: 20_000 })); // configured above the ordinary budget: the setter's own budget carries it
    await post(app({ timeoutMs: 1_500, killSwitchWaitMs: 20_000 })); // a tiny ordinary budget: the setter's own budget still carries it
    const waits = vi.mocked(setKillSwitch).mock.calls.map((c) => c[2].waitMs);
    expect(waits).toEqual([8_000, 3_000, 20_000, 20_000]);
  });
});

describe("the route's own refusals", () => {
  it("a credential with the scope but no person behind it is 403 wrong_principal_kind and nothing is switched", async () => {
    // No agent key can hold the scope (the database refuses it, 0036), so the check is reached
    // only by a principal this stub makes: a verified key whose user is gone (review of #527, 4).
    const real = await vi.importActual<typeof import("@levyrail/db")>("@levyrail/db");
    vi.mocked(verifyApiKey).mockImplementationOnce(async (...args) => {
      const verified = await real.verifyApiKey(...args);
      // The verified key as it would be with no user behind it.
      return Object.fromEntries(
        Object.entries(verified).filter(([k]) => k !== "userId"),
      ) as typeof verified;
    });
    const res = await post(app());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "wrong_principal_kind" });
    expect(vi.mocked(setKillSwitch)).not.toHaveBeenCalled();
  });

  it("a user who is not of the org is the generic 404, never a 500 (review of #527, 5)", async () => {
    vi.mocked(setKillSwitch).mockRejectedValueOnce(
      new ActionError("forbidden", "actor is not a user of the organization"),
    );
    const res = await post(app());
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "not_found" });
  });
});
