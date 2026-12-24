import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Activity } from "../src/Activity.js";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import type { ActionListQuery, PlannedApi } from "../src/planned.js";
import { ACTION_A1, ACTION_A2, ACTION_B1, SITE_A, SITE_B } from "./fixtures.js";

/**
 * Activity (redesign spec v1): four views over the list route, a type filter, more pages by
 * cursor, each row a link to its receipt. Behind `VITE_ACTIVITY`; two workspaces, two sites.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
  document.title = "Levyrail";
});

const row = (
  id: string,
  site: string,
  [authorization, execution, verification]: [string, string, string],
  evidence: "verified" | "observed" | null = null,
  type = "wordpress.update_post",
): ActionStatus =>
  ({
    action_id: id,
    type,
    site_id: site,
    sandbox: false,
    execution_mode: "managed",
    status: { authorization, execution, verification },
    evidence_level: evidence,
    expires_at: "2026-12-19T03:00:00Z",
    closed_at: null,
  }) as ActionStatus;

function api(
  pages: Record<string, { data: ActionStatus[]; next_cursor: string | null }>,
  fail = new Set<string>(),
): Pick<PlannedApi, "listActions"> & { calls: ActionListQuery[] } {
  const calls: ActionListQuery[] = [];
  return {
    calls,
    listActions: (q = {}) => {
      calls.push(q);
      const key = q.cursor ?? "first";
      if (fail.has(key)) return Promise.reject(new Error("offline"));
      return Promise.resolve(pages[key] ?? { data: [], next_cursor: null });
    },
  };
}

describe("Activity views", () => {
  it("each tab asks its own query; a row links to its receipt; nothing is decided here", async () => {
    const a = api({
      first: {
        data: [
          row(ACTION_A1, SITE_A, ["AUTHORIZED", "SUCCEEDED", "VERIFIED"], "verified"),
          row(ACTION_A2, SITE_B, ["PENDING", "NOT_STARTED", "NOT_CHECKED"]),
        ],
        next_cursor: null,
      },
    });
    render(<Activity api={a} />);
    const link = (await screen.findAllByRole("link", { name: "wordpress.update_post" }))[0];
    expect(link?.getAttribute("href")).toBe(`/actions/${ACTION_A1}/receipt`);
    expect(screen.queryByRole("button", { name: /approve|reject/i })).toBeNull();
    for (const [tab, query] of [
      ["Waiting", { authorization_status: "PENDING" }],
      ["Verified", { verification_status: "VERIFIED" }],
      ["Failed", { execution_status: "FAILED" }],
      ["All", {}],
    ] as const) {
      fireEvent.click(screen.getByRole("tab", { name: tab }));
      await waitFor(() => {
        expect(a.calls.at(-1)).toEqual({ ...query, limit: 25 });
      });
    }
  });

  it("in the Verified view an unbacked VERIFIED still reads UNKNOWN (hard rule 6)", async () => {
    const a = api({
      first: {
        data: [row(ACTION_A1, SITE_A, ["AUTHORIZED", "SUCCEEDED", "VERIFIED"], "observed")],
        next_cursor: null,
      },
    });
    render(<Activity api={a} />);
    fireEvent.click(screen.getByRole("tab", { name: "Verified" }));
    const table = await screen.findByRole("table", { name: "Verified actions" });
    await within(table).findByText("Unknown");
    expect(within(table).queryByText("Verified")).toBeNull();
  });

  it("filters by type and clears it", async () => {
    const a = api({});
    render(<Activity api={a} />);
    await screen.findByText("No actions yet.");
    fireEvent.change(screen.getByLabelText("Action type"), {
      target: { value: " mailchimp.create_campaign " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    await waitFor(() => {
      expect(a.calls.at(-1)).toEqual({ type: "mailchimp.create_campaign", limit: 25 });
    });
    await screen.findByText("No mailchimp.create_campaign actions here.");
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => {
      expect(a.calls.at(-1)).toEqual({ limit: 25 });
    });
  });

  it("loads the next page by cursor, keeps the rows on a failed page and says so", async () => {
    const a = api(
      {
        first: {
          data: [row(ACTION_A1, SITE_A, ["PENDING", "NOT_STARTED", "NOT_CHECKED"])],
          next_cursor: "c1",
        },
        c1: {
          data: [
            row(
              ACTION_A2,
              SITE_B,
              ["REJECTED", "NOT_STARTED", "NOT_CHECKED"],
              null,
              "http.request",
            ),
          ],
          next_cursor: null,
        },
      },
      new Set(["c1"]),
    );
    render(<Activity api={a} />);
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    await screen.findByRole("alert");
    expect(screen.getAllByRole("link", { name: "wordpress.update_post" })).toHaveLength(1);
    expect(a.calls.at(-1)).toEqual({ limit: 25, cursor: "c1" });
  });

  it("a failed first read offers a retry, never an empty list", async () => {
    const a = api({}, new Set(["first"]));
    render(<Activity api={a} />);
    await screen.findByRole("button", { name: /try again|retry/i });
    expect(screen.queryByText("No actions yet.")).toBeNull();
  });
});

/** A list route whose answers the test releases one by one, by view and cursor. */
function held() {
  const waiting = new Map<
    string,
    (page: { data: ActionStatus[]; next_cursor: string | null }) => void
  >();
  const keyOf = (q: ActionListQuery) =>
    `${q.verification_status ?? q.authorization_status ?? q.execution_status ?? "all"}:${q.cursor ?? "first"}`;
  return {
    release: (key: string, data: ActionStatus[], next: string | null = null) => {
      const answer = waiting.get(key);
      if (answer === undefined) throw new Error(`nothing asked for ${key}`);
      answer({ data, next_cursor: next });
    },
    api: {
      listActions: (q: ActionListQuery = {}) =>
        new Promise<{ data: ActionStatus[]; next_cursor: string | null }>((resolve) => {
          waiting.set(keyOf(q), resolve);
        }),
    },
  };
}
const AUTH = ["AUTHORIZED", "SUCCEEDED", "VERIFIED"] as [string, string, string];

describe("Activity: a late answer never lands in another view (C9 S1 on #1745)", () => {
  it("a next page that answers after a tab switch is dropped", async () => {
    const h = held();
    render(<Activity api={h.api} />);
    await waitFor(() => {
      h.release("all:first", [row(ACTION_A1, SITE_A, AUTH, "verified", "all.one")], "c2");
    });
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    fireEvent.click(screen.getByRole("tab", { name: "Verified" }));
    await waitFor(() => {
      h.release("VERIFIED:first", [row(ACTION_B1, SITE_B, AUTH, "verified", "verified.one")]);
    });
    const table = await screen.findByRole("table", { name: "Verified actions" });
    await within(table).findByRole("link", { name: "verified.one" });
    h.release("all:c2", [row(ACTION_A2, SITE_A, AUTH, "verified", "all.two")]);
    await new Promise((r) => setTimeout(r, 0));
    expect(within(table).queryByRole("link", { name: "all.one" })).toBeNull();
    expect(within(table).queryByRole("link", { name: "all.two" })).toBeNull();
    within(table).getByRole("link", { name: "verified.one" });
  });

  it("a first page that answers after a tab switch is dropped", async () => {
    const h = held();
    render(<Activity api={h.api} />);
    fireEvent.click(screen.getByRole("tab", { name: "Waiting" }));
    await waitFor(() => {
      h.release("PENDING:first", [
        row(ACTION_B1, SITE_B, ["PENDING", "NOT_STARTED", "NOT_CHECKED"], null, "waiting.one"),
      ]);
    });
    await screen.findByRole("link", { name: "waiting.one" });
    h.release("all:first", [row(ACTION_A1, SITE_A, AUTH, "verified", "all.one")]);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("link", { name: "all.one" })).toBeNull();
  });
});

describe("Activity: a failed next page", () => {
  it("offers one retry, not two buttons for the same page (C9 nit on #1745)", async () => {
    const a = api(
      {
        first: {
          data: [row(ACTION_A1, SITE_A, ["PENDING", "NOT_STARTED", "NOT_CHECKED"])],
          next_cursor: "c1",
        },
      },
      new Set(["c1"]),
    );
    render(<Activity api={a} />);
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /try again|retry/i })).toHaveLength(1);
  });
});

const SESSIONS = {
  a: {
    user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: "Ann", email: "a@a.example" },
    org: { id: "00000000-0000-4000-8000-0000000000a1", name: "Workspace A" },
    expires_at: "2030-01-01T00:00:00Z",
  },
  b: {
    user: { id: "00000000-0000-4000-8000-0000000000bb", display_name: "Bo", email: "b@b.example" },
    org: { id: "00000000-0000-4000-8000-0000000000b1", name: "Workspace B" },
    expires_at: "2030-01-01T00:00:00Z",
  },
} as const;
const ROWS = {
  a: [row(ACTION_A1, SITE_A, ["PENDING", "NOT_STARTED", "NOT_CHECKED"])],
  b: [row(ACTION_A2, SITE_B, ["PENDING", "NOT_STARTED", "NOT_CHECKED"], null, "http.request")],
};
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );
function open(path: string, account: "a" | "b") {
  window.history.replaceState(null, "", path);
  const asked: string[] = [];
  const client = createApiClient(
    (url, init) => {
      const u = new URL(url instanceof Request ? url.url : url, "http://x");
      const key = `${init?.method ?? "GET"} ${u.pathname}`;
      asked.push(key);
      if (key === "GET /v1/session") return json(200, SESSIONS[account]);
      if (key === "GET /v1/actions") return json(200, { data: ROWS[account], next_cursor: null });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return asked;
}

describe("Activity behind VITE_ACTIVITY", () => {
  it("flag off: no link, /activity is not found", async () => {
    open("/activity", "a");
    await screen.findByRole("heading", { name: "Page not found" });
    expect(screen.queryByRole("link", { name: "Activity" })).toBeNull();
    await waitFor(() => {
      expect(document.title).toBe("Page not found · Levyrail");
    });
  });

  it("flag on: a link before Approvals, the page and its title; each workspace sees its own", async () => {
    vi.stubEnv("VITE_ACTIVITY", "1");
    open("/activity", "a");
    await screen.findByRole("heading", { name: "Activity", level: 1 });
    const link = screen.getByRole("link", { name: "Activity" });
    const group = link.closest("ul");
    if (group === null) throw new Error("the link is in no list");
    const names = within(group)
      .getAllByRole("link")
      .map((l) => l.textContent);
    expect(names.indexOf("Activity")).toBe(names.indexOf("Approvals") + 1);
    await screen.findByRole("link", { name: "wordpress.update_post" });
    await waitFor(() => {
      expect(document.title).toBe("Activity · Levyrail");
    });
    cleanup();
    open("/activity", "b");
    await screen.findByRole("link", { name: "http.request" });
    expect(screen.queryByRole("link", { name: "wordpress.update_post" })).toBeNull();
  });
});
