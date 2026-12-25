import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

// The ten-minute path (docs/lev-005/screen-first-run.md): callback → queue → /start → key →
// first action → approve → receipt. A real ApiClient over a scripted fetch.

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/auth/callback#token=tok-1");
});

const USER_A = "00000000-0000-4000-8000-0000000000aa";
const USER_B = "00000000-0000-4000-8000-0000000000bb";
const ORG_A_ID = "00000000-0000-4000-8000-00000000000a";
const ORG_B_ID = "00000000-0000-4000-8000-00000000000b";
const HASH = "c".repeat(64);
const ACTION = "00000000-0000-4000-8000-000000000c01";
const KEY_SECRET = "lr_live_SECRETSECRET1234";
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function session(userId: string, orgId: string, email: string) {
  return {
    user: { id: userId, display_name: null, email },
    org: { id: orgId, name: "Sample workspace" },
    csrf_token: "csrf",
    expires_at: "2026-12-24T08:00:00Z",
  };
}
const status = (authorization: string, execution: string) => ({
  action_id: ACTION,
  type: "custom.hello",
  execution_mode: "delegated",
  workflow_id: null,
  site_id: null,
  post_id: null,
  status: { authorization, execution, verification: "NOT_CHECKED" },
  evidence_level: execution === "SUCCEEDED" ? "self_reported" : null,
  snapshot_hash: HASH,
  expires_at: "2026-12-24T09:00:00Z",
  closed_at: null,
});
const receipt = (authorization: string, execution: string) => ({
  schema: "levyrail.receipt.v1",
  receipt_id: "00000000-0000-4000-8000-0000000000e1",
  action_id: ACTION,
  workflow_id: null,
  type: "custom.hello",
  execution_mode: "delegated",
  evidence_level: execution === "SUCCEEDED" ? "self_reported" : null,
  target: { kind: "generic" },
  snapshot: { schema: "levyrail.action.v1", hash: HASH, content: { message: "Hello" } },
  policy: {
    version: null,
    decision: "REQUIRE_APPROVAL",
    matched_rules: [],
    document_hash: null,
    reason: "no policy version",
  },
  authorization: {
    status: authorization,
    expires_at: "2026-12-24T09:00:00Z",
    approval:
      authorization === "AUTHORIZED"
        ? {
            decision: "approve",
            snapshot_hash: HASH,
            approver: { user_id: USER_A, display_name: null },
            decided_at: "2026-12-02T10:05:00Z",
          }
        : null,
  },
  execution: {
    status: execution,
    closed_at: execution === "SUCCEEDED" ? "2026-12-02T10:09:00Z" : null,
    reconciliation_pending: false,
    manual_check_required: false,
    attempts: [],
    // The customer's agent asked for a token and reported; nothing else is known about the work.
    report:
      execution === "SUCCEEDED"
        ? {
            outcome: "succeeded",
            late: false,
            external_action_id: null,
            reported_at: "2026-12-02T10:09:00Z",
          }
        : null,
    token:
      execution === "SUCCEEDED"
        ? {
            issued_at: "2026-12-02T10:07:00Z",
            expires_at: "2026-12-02T10:17:00Z",
            state: "redeemed",
          }
        : null,
  },
  verification: { status: "NOT_CHECKED", planned_checks: [], results: [] },
  cost: {
    currency: "USD",
    lines: [],
    total: { state: "known", amount_micros: "0" },
  },
  events: [],
});

/** The customer's side of the world: the agent proposes, the person approves, the agent reports. */
function world(sessions: ReturnType<typeof session>[]) {
  const state = {
    proposed: false,
    authorization: "PENDING",
    execution: "NOT_STARTED",
    listFails: false,
    hold: null as Promise<void> | null,
  };
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path =
      typeof url === "string" ? url : url instanceof URL ? url.pathname + url.search : url.url;
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const who = sessions[0];
    if (who === undefined) return Promise.reject(new TypeError("no session"));
    const route = `${method} ${path.split("?")[0]}`;
    const answer = (): Response => {
      switch (route) {
        case "POST /v1/auth/magic-link/verify":
          return json(200, who);
        case "GET /v1/session":
          return json(401, { code: "unauthorized" });
        case "GET /v1/actions":
          if (state.listFails) return json(500, { code: "internal" });
          return json(200, {
            data: state.proposed ? [status(state.authorization, state.execution)] : [],
            next_cursor: null,
          });
        case "GET /v1/api-keys":
          return json(200, { data: [], next_cursor: null });
        case "POST /v1/api-keys":
          return json(201, {
            id: "00000000-0000-4000-8000-0000000000a1",
            prefix: "lr_live_SECRETSE",
            created_at: "2026-12-02T10:01:00Z",
            revoked_at: null,
            kind: "agent",
            agent_name: "sample-agent",
            scopes: ["actions:write", "actions:read", "receipts:read"],
            key: KEY_SECRET,
          });
        case `GET /v1/actions/${ACTION}`:
          return state.proposed
            ? json(200, status(state.authorization, state.execution))
            : json(404, { code: "not_found" });
        case `GET /v1/actions/${ACTION}/receipt`:
          return state.proposed
            ? json(200, receipt(state.authorization, state.execution))
            : json(404, { code: "not_found" });
        case `POST /v1/approvals/${ACTION}/decision`:
          state.authorization = "AUTHORIZED";
          state.execution = "QUEUED";
          return json(200, {
            action_id: ACTION,
            decision: "approve",
            snapshot_hash: HASH,
            approver: { user_id: who.user.id, display_name: null },
            decided_at: "2026-12-02T10:05:00Z",
          });
        default:
          return json(404, { code: "not_found" });
      }
    };
    return route === "GET /v1/actions" && state.hold !== null
      ? state.hold.then(answer)
      : Promise.resolve(answer());
  };
  return {
    state,
    calls,
    client: createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf"),
  };
}
/** Everything a Storage holds, as plain data. */
const storage = (s: Storage) =>
  Object.fromEntries(
    Array.from({ length: s.length }, (_, i) => s.key(i) ?? "").map((k) => [k, s.getItem(k)]),
  );
const noHumanCheck = () => Promise.reject(new Error("not used"));
const A = session(USER_A, ORG_A_ID, "anna@a.example");
const B = session(USER_B, ORG_B_ID, "ben@b.example");

describe("first run: magic link → workspace → key → first action → receipt", () => {
  it("walks the whole path, and the receipt says 'self-reported', never 'verified'", async () => {
    const w = world([A]);
    render(<App client={w.client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Sample workspace");
    expect(window.location.pathname).toBe("/overview");

    // An empty workspace points to the way in; the link goes to /start.
    fireEvent.click(screen.getAllByRole("link", { name: "Approvals" })[0] as HTMLElement);
    await screen.findByText("No actions.");
    const hint = (await screen.findByText(/New here\?/)).closest("p");
    expect(hint?.textContent).toBe(
      "New here? Get started: create an agent key and propose a first action.",
    );
    fireEvent.click(within(hint as HTMLElement).getByRole("link", { name: "Get started" }));
    await screen.findByRole("heading", { name: "Get started" });
    expect(window.location.pathname).toBe("/start");

    // The key: shown once, with the script; nothing in browser storage.
    fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
    expect((await screen.findByTestId("new-key")).textContent).toBe(KEY_SECRET);
    expect(screen.getByTestId("script").textContent).toContain("/v1/actions");
    expect(JSON.stringify(storage(window.localStorage))).not.toContain(KEY_SECRET);
    expect(JSON.stringify(storage(window.sessionStorage))).not.toContain(KEY_SECRET);
    expect(w.calls.filter((c) => c.method === "POST" && c.path === "/v1/api-keys")).toHaveLength(1);

    // The customer's agent proposes; the page only watches.
    await screen.findByText("Waiting for your first action…");
    w.state.proposed = true;
    const review = await screen.findByRole(
      "link",
      { name: "Review and approve it" },
      { timeout: 12_000 },
    );
    expect(w.calls.filter((c) => c.method === "POST" && c.path === "/v1/actions")).toHaveLength(0);
    fireEvent.click(review);

    // The person approves exactly the snapshot on the screen.
    await screen.findByTestId("snapshot-hash");
    expect(screen.getByTestId("snapshot-hash").textContent).toBe(HASH);
    fireEvent.click(screen.getByRole("button", { name: "Approve this version" }));
    await screen.findByText("Approved.");
    expect(w.calls.find((c) => c.path === `/v1/approvals/${ACTION}/decision`)?.body).toEqual({
      decision: "approve",
      snapshot_hash: HASH,
    });

    // The customer's agent reports success; nothing was verified.
    w.state.execution = "SUCCEEDED";
    fireEvent.click(await screen.findByRole("link", { name: "Receipt" }));
    await screen.findByRole("region", { name: "Execution" });
    const evidence = screen.getByText("Evidence level", { selector: "dt" }).nextElementSibling;
    expect(evidence?.textContent).toBe("Self-reported by the customer: not checked by Levyrail");
    const verification = within(screen.getByRole("region", { name: "Verification" }));
    expect(verification.getAllByRole("paragraph")[0]?.querySelector("code")?.textContent).toBe(
      "NOT_CHECKED",
    );
    expect(document.body.textContent).not.toMatch(/verified/i);
  }, 30_000);

  it("the hint is shown for an empty workspace only: not while a filter is on, loading, failed, or when there are actions", async () => {
    const w = world([A]);
    render(<App client={w.client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Sample workspace");
    fireEvent.click(screen.getAllByRole("link", { name: "Approvals" })[0] as HTMLElement);
    await screen.findByText(/New here\?/);
    const stateFilter = () => screen.getByLabelText(/^State/);
    // A state filter: an empty filtered list says nothing about the workspace.
    fireEvent.change(stateFilter(), { target: { value: "EXPIRED" } });
    await waitFor(() => {
      expect(screen.queryByText(/New here\?/)).toBeNull();
    });
    await screen.findByText("No actions.");
    // Not while the list is loading: the hint waits for the answer.
    let release = () => {};
    w.state.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    fireEvent.change(stateFilter(), { target: { value: "" } });
    await screen.findByText("Loading…");
    expect(screen.queryByText(/New here\?/)).toBeNull();
    release();
    w.state.hold = null;
    await screen.findByText(/New here\?/);
    // Not after a failed load: nothing is known about the workspace.
    w.state.listFails = true;
    fireEvent.change(stateFilter(), { target: { value: "PENDING" } });
    await screen.findByText("Could not load the actions.");
    expect(screen.queryByText(/New here\?/)).toBeNull();
    w.state.listFails = false;
    // Not when the workspace has actions.
    w.state.proposed = true;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("link", { name: "custom.hello" });
    expect(screen.queryByText(/New here\?/)).toBeNull();
  });

  it("another user on the same browser has their own clock and sees nothing of the first user's key", async () => {
    // The first user opened /start nine minutes ago.
    window.localStorage.setItem(
      `levyrail.onboarding.started.${USER_A}`,
      new Date(Date.now() - 9 * 60 * 1000).toISOString(),
    );
    const first = world([A]);
    render(<App client={first.client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as anna@a.example · Sample workspace");
    fireEvent.click(screen.getAllByRole("link", { name: "Approvals" })[0] as HTMLElement);
    await screen.findByText(/New here\?/);
    fireEvent.click(screen.getAllByRole("link", { name: "Get started" })[0] as HTMLElement);
    fireEvent.click(await screen.findByRole("button", { name: "Create the key for sample-agent" }));
    await screen.findByTestId("new-key");
    expect(screen.getByTestId("clock").textContent).toMatch(/^9:\d\d since you first opened/);
    cleanup();

    window.history.replaceState(null, "", "/auth/callback#token=tok-2");
    const second = world([B]);
    render(<App client={second.client} humanCheck={noHumanCheck} />);
    await screen.findByText("Signed in as ben@b.example · Sample workspace");
    fireEvent.click(screen.getAllByRole("link", { name: "Approvals" })[0] as HTMLElement);
    await screen.findByText(/New here\?/);
    fireEvent.click(screen.getAllByRole("link", { name: "Get started" })[0] as HTMLElement);
    await screen.findByRole("heading", { name: "Get started" });
    expect(screen.queryByTestId("new-key")).toBeNull();
    expect(document.body.textContent).not.toContain(KEY_SECRET);
    // One stored start time per user id, never a key.
    expect(Object.keys(storage(window.localStorage)).sort()).toEqual([
      `levyrail.onboarding.started.${USER_A}`,
      `levyrail.onboarding.started.${USER_B}`,
    ]);
    expect(screen.getByTestId("clock").textContent).toMatch(/^0:0\d since you first opened/);
  });
});
