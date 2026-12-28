// R6-12a (C12, round 6): a 429 read as "Could not reach Levyrail." or "Could not load …", so the
// person was told neither that the request came too often nor how long to wait. Now it says
// "Too many requests for now. Try again in N s." (in minutes from 120 s), from Retry-After, in the
// shell and on the Overview's lists. A daily quota (`quota_exceeded`) is not a short wait: the
// caller's own line shows (C9 on #2626). Two workspaces.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem, createApiClient } from "../src/api.js";
import { App } from "../src/App.js";
import { OverviewActions } from "../src/OverviewActions.js";
import { rateLimitedLine } from "../src/rate-limited.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/overview");
});

describe("rateLimitedLine", () => {
  const limited = (retryAfterSeconds?: number) =>
    rateLimitedLine(
      new ApiProblem(
        retryAfterSeconds === undefined
          ? { status: 429, code: "rate_limited" }
          : { status: 429, code: "rate_limited", retryAfterSeconds },
      ),
    );
  it("names the wait from Retry-After in seconds, in minutes from 120 s, or 'shortly'", () => {
    expect(limited(12)).toBe("Too many requests for now. Try again in 12 s.");
    expect(limited(119)).toBe("Too many requests for now. Try again in 119 s.");
    expect(limited(120)).toBe("Too many requests for now. Try again in 2 min.");
    expect(limited(3600)).toBe("Too many requests for now. Try again in 60 min.");
    expect(limited(3601)).toBe("Too many requests for now. Try again in 61 min.");
    expect(limited()).toBe("Too many requests for now. Try again shortly.");
    expect(limited(0)).toBe("Too many requests for now. Try again shortly.");
  });
  it("a daily quota, another status or no API answer is not a short wait: null", () => {
    expect(
      rateLimitedLine(
        new ApiProblem({ status: 429, code: "quota_exceeded", retryAfterSeconds: 30 }),
      ),
    ).toBeNull();
    expect(rateLimitedLine(new ApiProblem({ status: 503, code: "unavailable" }))).toBeNull();
    expect(rateLimitedLine(new TypeError("network"))).toBeNull();
  });
});

describe.each([
  ["a", 12],
  ["b", 40],
])("a 429 (org %s)", (_org, wait) => {
  it("the Overview's list says so, with the wait", async () => {
    render(
      <OverviewActions
        api={{
          listActions: () =>
            Promise.reject(
              new ApiProblem({ status: 429, code: "rate_limited", retryAfterSeconds: wait }),
            ),
        }}
        title="Waiting for approval"
        query={{ authorization_status: "PENDING" }}
        limit={5}
        allHref="/approvals"
        empty="Nothing waits."
      />,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      `Too many requests for now. Try again in ${String(wait)} s.`,
    );
  });

  it("the shell says so instead of 'Could not reach Levyrail.'", async () => {
    const fetchImpl = () =>
      Promise.resolve(
        new Response(JSON.stringify({ code: "rate_limited" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": String(wait) },
        }),
      );
    const client = createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf-a");
    render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(`Too many requests for now. Try again in ${String(wait)} s.`);
  });
});
