import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { CONNECT_ERROR_SENTENCES, forgetConnectResult } from "../src/connectors.js";

/**
 * The API sends the browser to `/connectors?connected=<provider>` or `/connectors?error=<code>`
 * after a connect (ADR-011 §2.5): the page is routed with no build flag, has its title, says the
 * result once and takes the query out of the address bar. Two workspaces: each lists only its own
 * accounts, and no request names an org or a user.
 */
afterEach(() => {
  cleanup();
  forgetConnectResult();
  window.history.replaceState(null, "", "/approvals");
  document.title = "Levyrail";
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
const ACCOUNTS = {
  a: [
    {
      id: "00000000-0000-4000-8000-00000000a001",
      provider: "notion",
      label: "Notion of A",
      host: null,
      created_at: "2026-12-01T10:00:00Z",
      revoked_at: null,
    },
  ],
  b: [
    {
      id: "00000000-0000-4000-8000-00000000b001",
      provider: "woocommerce",
      label: "Store of B",
      host: "shop.b.example",
      created_at: "2026-12-01T10:00:00Z",
      revoked_at: null,
    },
  ],
};
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );

function open(path: string, account: "a" | "b") {
  window.history.replaceState(null, "", path);
  const asked: { key: string; url: string; body: string; headers: string }[] = [];
  const client = createApiClient(
    (url, init) => {
      const raw = url instanceof Request ? url.url : url.toString();
      const key = `${init?.method ?? "GET"} ${new URL(raw, "http://x").pathname}`;
      asked.push({
        key,
        url: raw,
        body: typeof init?.body === "string" ? init.body : "",
        headers: JSON.stringify(init?.headers ?? {}),
      });
      if (key === "GET /v1/session") return json(200, SESSIONS[account]);
      if (key === "GET /v1/connectors/accounts")
        return json(200, { data: ACCOUNTS[account], more: false });
      if (key === "POST /v1/connectors/oauth/notion/start") return json(404, { code: "not_found" });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return asked;
}

describe("the connectors page in the app", () => {
  it("is routed without a flag, titled, and lists the workspace's accounts", async () => {
    const asked = open("/connections", "a");
    await screen.findByRole("heading", { name: "Connections", level: 1 });
    await screen.findByText("Notion of A");
    expect(screen.queryByText("Page not found")).toBeNull();
    expect(asked.map((a) => a.key)).toContain("GET /v1/connectors/accounts");
    await waitFor(() => {
      expect(document.title).toBe("Connections · Levyrail");
    });
  });

  it("the return of a failed connect: said once, the address cleaned", async () => {
    open("/connections?error=key_check_failed", "b");
    await screen.findByText("Store of B");
    expect(screen.getByText(CONNECT_ERROR_SENTENCES.key_check_failed)).toBeTruthy();
    expect(window.location.pathname).toBe("/connections");
    expect(window.location.search).toBe("");
  });

  it("?connected=notion says Connected only in the workspace that has a live Notion account", async () => {
    open("/connections?connected=notion", "a");
    await screen.findByText("Notion of A");
    expect(screen.getByText("Connected: Notion.")).toBeTruthy();
    cleanup();
    forgetConnectResult();
    open("/connections?connected=notion", "b");
    await screen.findByText("Store of B");
    expect(screen.queryByText("Connected: Notion.")).toBeNull();
    expect(screen.getByText(/Back from the connection page/)).toBeTruthy();
  });

  it("a second workspace: only its own accounts; no request names an org or a user", async () => {
    open("/connections", "a");
    await screen.findByText("Notion of A");
    cleanup();
    const asked = open("/connections", "b");
    await screen.findByText("Store of B");
    expect(document.body.textContent).not.toContain("Notion of A");
    fireEvent.click(screen.getByRole("button", { name: "Connect Notion" }));
    await screen.findByText("Connecting Notion is not available yet.");
    expect(asked.map((a) => a.key)).toContain("POST /v1/connectors/oauth/notion/start");
    for (const a of asked.filter((x) => x.key !== "GET /v1/session")) {
      for (const s of Object.values(SESSIONS)) {
        for (const id of [s.org.id, s.user.id]) {
          expect(a.url).not.toContain(id);
          expect(a.body).not.toContain(id);
          expect(a.headers).not.toContain(id);
        }
      }
    }
  });
});
