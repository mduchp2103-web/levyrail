// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ApiProblem, SessionTagMismatch, StaleResponse, type ApiClient } from "../src/api.js";
import { createSessionGuard, type Outcome } from "../src/session-guard.js";

// ADR-005 §9 (#340): a dropped answer or a 409 session_changed makes the guard ask the session.
function guardFor(refusal: Error, found: Outcome) {
  const events: string[] = [];
  const client: ApiClient = { resetScope: () => undefined, request: () => Promise.reject(refusal) };
  const guard: ReturnType<typeof createSessionGuard> = createSessionGuard(client, {
    ended: () => events.push("ended"),
    check: () => {
      events.push("check");
      const done = guard.begin();
      queueMicrotask(() => {
        done(found);
      });
    },
  });
  return { guard, events };
}

describe("session guard: a session tag that moved", () => {
  it.each([
    ["a dropped answer", () => new SessionTagMismatch("/v1/actions")],
    ["a 409 session_changed", () => new ApiProblem({ status: 409, code: "session_changed" })],
  ])("%s asks the session; another user or org → StaleResponse", async (_, make) => {
    const { guard, events } = guardFor(make(), "changed");
    await expect(guard.client.request("GET", "/v1/actions")).rejects.toBeInstanceOf(StaleResponse);
    expect(events).toEqual(["check"]);
  });

  it.each([
    ["a dropped answer", () => new SessionTagMismatch("/v1/actions"), SessionTagMismatch],
    [
      "a 409 session_changed",
      () => new ApiProblem({ status: 409, code: "session_changed" }),
      ApiProblem,
    ],
  ])("%s with the same user and org → its own failure, never data", async (_, make, kind) => {
    const { guard, events } = guardFor(make(), "same");
    await expect(guard.client.request("GET", "/v1/actions")).rejects.toBeInstanceOf(kind);
    expect(events).toEqual(["check"]);
  });

  it("a 409 session_changed on sign-out asks the session too (the cookie is another's)", async () => {
    const { guard, events } = guardFor(
      new ApiProblem({ status: 409, code: "session_changed" }),
      "changed",
    );
    await expect(guard.client.request("DELETE", "/v1/session")).rejects.toBeInstanceOf(ApiProblem);
    expect(events).toEqual(["check"]);
  });

  it("other 409s and other errors do not ask the session", async () => {
    const { guard, events } = guardFor(
      new ApiProblem({ status: 409, code: "kill_switch_active" }),
      "same",
    );
    await expect(guard.client.request("POST", "/v1/actions/x/cancel")).rejects.toBeInstanceOf(
      ApiProblem,
    );
    expect(events).toEqual([]);
  });
});
