// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { createSessionGuard } from "../src/session-guard.js";

function guardFor(refusal: ApiProblem) {
  const events: string[] = [];
  const client: ApiClient = {
    resetScope: () => undefined,
    request: () => Promise.reject(refusal),
  };
  const guard = createSessionGuard(client, {
    ended: () => events.push("ended"),
    locked: () => events.push("locked"),
    check: () => events.push("check"),
  });
  return { guard, events };
}

describe("session guard: an account locked while screens are open", () => {
  it("403 account_locked on any screen request calls locked, not ended, and still throws", async () => {
    const { guard, events } = guardFor(new ApiProblem({ status: 403, code: "account_locked" }));
    await expect(guard.client.request("GET", "/v1/usage")).rejects.toBeInstanceOf(ApiProblem);
    expect(events).toEqual(["locked"]);
  });

  it.each([
    ["a 403 with another code", 403, "forbidden_scope"],
    ["a 409 kill_switch_active", 409, "kill_switch_active"],
    ["a 401", 401, "unauthorized"],
  ])("%s does not call locked", async (_, status, code) => {
    const { guard, events } = guardFor(new ApiProblem({ status, code }));
    await expect(guard.client.request("GET", "/v1/usage")).rejects.toBeInstanceOf(ApiProblem);
    expect(events).not.toContain("locked");
  });
});
