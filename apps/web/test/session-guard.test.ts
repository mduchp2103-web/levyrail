// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ApiProblem, StaleResponse, type ApiClient } from "../src/api.js";
import { createSessionGuard } from "../src/session-guard.js";

/** A client whose answers the test releases by hand, in any order. */
function manual() {
  const sent: string[] = [];
  const open = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  const client: ApiClient = {
    resetScope: () => undefined,
    request: <T>(_: string, path: string) =>
      new Promise<T>((resolve, reject) => {
        sent.push(path);
        open.set(path, { resolve: resolve as (v: unknown) => void, reject });
      }),
  };
  return { client, sent, answer: (path: string, value: unknown) => open.get(path)?.resolve(value) };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
/** What a promise has done so far, without waiting for it. */
function watch(p: Promise<unknown>) {
  const seen: { state: "pending" | "ok" | "failed"; value?: unknown } = { state: "pending" };
  p.then(
    (value) => Object.assign(seen, { state: "ok", value }),
    (value: unknown) => Object.assign(seen, { state: "failed", value }),
  );
  return seen;
}

function setup() {
  const m = manual();
  const events: string[] = [];
  const guard = createSessionGuard(m.client, {
    ended: () => events.push("ended"),
    check: () => {
      events.push("check");
      finish = guard.begin();
    },
  });
  let finish: (o: "same" | "changed") => void = () => undefined;
  return {
    ...m,
    guard,
    events,
    finishCheck: (o: "same" | "changed") => {
      finish(o);
    },
  };
}

describe("session guard (review of C6 on #319)", () => {
  it("with no check in flight, requests and answers pass straight through", async () => {
    const { guard, sent, answer } = setup();
    const rows = watch(guard.client.request("GET", "/v1/actions"));
    await tick();
    expect(sent).toEqual(["/v1/actions"]);
    answer("/v1/actions", { data: [] });
    await tick();
    expect(rows).toEqual({ state: "ok", value: { data: [] } });
  });

  it("a request made while the session is being checked is not sent until the check says 'same'", async () => {
    const { guard, sent, answer } = setup();
    const found = guard.begin();
    const rows = watch(guard.client.request("GET", "/v1/actions"));
    await tick();
    expect(sent).toEqual([]);
    found("same");
    await tick();
    expect(sent).toEqual(["/v1/actions"]);
    answer("/v1/actions", "rows");
    await tick();
    expect(rows).toEqual({ state: "ok", value: "rows" });
  });

  it("… and is never sent when the check finds another session", async () => {
    const { guard, sent } = setup();
    const found = guard.begin();
    const rows = watch(guard.client.request("GET", "/v1/actions"));
    found("changed");
    await tick();
    expect(sent).toEqual([]);
    expect(rows.state).toBe("failed");
    expect(rows.value).toBeInstanceOf(StaleResponse);
  });

  it("an answer that arrives during a check is held: delivered on 'same', discarded on 'changed'", async () => {
    for (const outcome of ["same", "changed"] as const) {
      const { guard, answer } = setup();
      const rows = watch(guard.client.request("GET", "/v1/actions?cursor=c1"));
      await tick();
      const found = guard.begin(); // the tab got the focus back: who is signed in?
      answer("/v1/actions?cursor=c1", "rows of whoever the cookie belongs to now");
      await tick();
      expect(rows.state).toBe("pending"); // not shown under the previous name
      found(outcome);
      await tick();
      if (outcome === "same") expect(rows.state).toBe("ok");
      else expect(rows.value).toBeInstanceOf(StaleResponse);
    }
  });

  it("a second check that starts before the first ends is waited for too", async () => {
    const { guard, sent } = setup();
    const first = guard.begin();
    const second = guard.begin();
    const rows = watch(guard.client.request("GET", "/v1/actions"));
    first("same");
    await tick();
    expect(sent).toEqual([]);
    second("changed");
    await tick();
    expect(sent).toEqual([]);
    expect(rows.value).toBeInstanceOf(StaleResponse);
  });

  it("the session's own requests are never held", async () => {
    const { guard, sent } = setup();
    guard.begin();
    void guard.client.request("GET", "/v1/session");
    void guard.client.request("DELETE", "/v1/session");
    void guard.client.request("POST", "/v1/auth/magic-link/verify");
    await tick();
    expect(sent).toEqual(["/v1/session", "/v1/session", "/v1/auth/magic-link/verify"]);
  });

  it("after distrust() the next request starts a check first, once, and waits for it", async () => {
    const { guard, sent, events, finishCheck } = setup();
    guard.distrust();
    void guard.client.request("GET", "/v1/actions");
    void guard.client.request("GET", "/v1/usage");
    await tick();
    expect(events).toEqual(["check"]);
    expect(sent).toEqual([]);
    finishCheck("same");
    await tick();
    expect(sent).toEqual(["/v1/actions", "/v1/usage"]);
    void guard.client.request("GET", "/v1/api-keys");
    await tick();
    expect(events).toEqual(["check"]); // trust is back: no second check
  });

  it("a 401 ends the session; other failures pass through unchanged", async () => {
    const events: string[] = [];
    const failing: ApiClient = {
      resetScope: () => undefined,
      request: (_, path) =>
        Promise.reject(
          new ApiProblem({
            status: path === "/a" ? 401 : 409,
            code: path === "/a" ? "unauthorized" : "x",
          }),
        ),
    };
    const guard = createSessionGuard(failing, {
      ended: () => events.push("ended"),
      check: () => undefined,
    });
    await expect(guard.client.request("GET", "/a")).rejects.toMatchObject({
      problem: { status: 401 },
    });
    await expect(guard.client.request("GET", "/b")).rejects.toMatchObject({
      problem: { status: 409 },
    });
    expect(events).toEqual(["ended"]);
  });

  it("an answer held across two checks is discarded when the later one finds another session", async () => {
    const { guard, answer } = setup();
    const rows = watch(guard.client.request("GET", "/v1/actions"));
    await tick();
    const first = guard.begin();
    answer("/v1/actions", "rows");
    await tick();
    const second = guard.begin();
    first("same");
    await tick();
    expect(rows.state).toBe("pending");
    second("changed");
    await tick();
    expect(rows.value).toBeInstanceOf(StaleResponse);
  });

  it("an error answer that arrives during a check is held too, and is stale if the session changed", async () => {
    const events: string[] = [];
    let fail: (e: unknown) => void = () => undefined;
    const client: ApiClient = {
      resetScope: () => undefined,
      request: () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    };
    const guard = createSessionGuard(client, {
      ended: () => events.push("ended"),
      check: () => undefined,
    });
    const rows = watch(guard.client.request("GET", "/v1/actions/of-tenant-b"));
    await tick();
    const found = guard.begin();
    fail(new ApiProblem({ status: 409, code: "not_pending" })); // an answer about B's action
    await tick();
    expect(rows.state).toBe("pending");
    found("changed");
    await tick();
    expect(rows.value).toBeInstanceOf(StaleResponse);
    expect(events).toEqual([]);
  });

  it("only the session routes themselves are exempt: /v1/sessions and the like are held", async () => {
    const { guard, sent } = setup();
    guard.begin();
    for (const path of ["/v1/sessions", "/v1/session-log", "/v1/session/devices", "/v1/authx"])
      void guard.client.request("GET", path);
    void guard.client.request("GET", "/v1/session?x=1");
    await tick();
    expect(sent).toEqual(["/v1/session?x=1"]);
  });
});
