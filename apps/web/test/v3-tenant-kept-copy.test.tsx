import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { OVERVIEW_PATH } from "../src/overview.js";

/**
 * A tenant switch drops the kept copy (C7 N1 on #2586): the read cache is one per signed-in
 * org and user, so a page shown under B never draws A's answer, and back under A the page reads
 * again instead of drawing what it kept before the switch.
 */
afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", OVERVIEW_PATH);
});

const session = (org: string) => ({
  user: { id: `u-${org}`, display_name: `User ${org}`, email: `user@${org}.example` },
  org: { id: `org-${org}`, name: `Client ${org.toUpperCase()}` },
  expires_at: "2026-12-01T08:00:00Z",
  locked: false,
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const waiting = (id: string, site: string) => ({
  action_id: id,
  type: "wordpress.update_post",
  site_id: site,
  status: { authorization: "PENDING", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
  evidence_level: null,
  expires_at: "2026-12-19T03:00:00Z",
  closed_at: null,
});
const A1 = "act_a1_0000000000000000000000001";
const B1 = "act_b1_0000000000000000000000001";
const rowOf = (id: string) => document.querySelector(`a[href="/actions/${id}"]`);
const never = () => new Promise<Response>(() => undefined);

describe("a tenant switch drops the kept copy (App level)", () => {
  it("A's waiting row is never drawn under B, nor drawn again under A before a new read", async () => {
    // Which session the server answers, and whether each org's list answers or hangs.
    let who = "a";
    const answers: Record<string, boolean> = { a: true, b: false };
    const fetchImpl = (url: RequestInfo | URL) => {
      const u = url instanceof Request ? url.url : url.toString();
      if (u.endsWith("/v1/session")) return Promise.resolve(json(200, session(who)));
      if (u.includes("/v1/actions") && u.includes("authorization_status=PENDING")) {
        if (!(answers[who] ?? false)) return never();
        const id = who === "a" ? A1 : B1;
        return Promise.resolve(
          json(200, { data: [waiting(id, `site-${who}`)], next_cursor: null }),
        );
      }
      return never();
    };
    const client = createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf");
    render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
    await screen.findByText("Signed in as user@a.example · Client A");
    await waitFor(() => {
      expect(rowOf(A1)).not.toBeNull();
    });

    // Switch to B (another tab signed in as B): B's list is still on its way.
    who = "b";
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await screen.findByText("Signed in as user@b.example · Client B");
    expect(rowOf(A1)).toBeNull();

    // Back to A, whose list now hangs: the page waits for it and does not draw A1 from before.
    who = "a";
    answers.a = false;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await screen.findByText("Signed in as user@a.example · Client A");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(rowOf(A1)).toBeNull();
  });
});
