// A client switch through the whole app (ADR-005 §12 item 5, #278 7596319712): the real API client
// and session guard over a scripted server. After a switch from client A1 to A2 the page shows
// Approvals of A2 and nothing of A1 stays (the old tag being refused is in clients-api.test.ts).
// Two tenants: account A's clients A1 and A2, each with its own action and site.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { action, ACTION_A1, ACTION_B1, HASH_A, HASH_B, SITE_A, SITE_B } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/approvals");
});

const A1 = "00000000-0000-4000-8000-0000000000a1";
const A2 = "00000000-0000-4000-8000-0000000000a2";
const tagOf = (org: string): string => (org === A1 ? "A" : "B").repeat(43);
const session = (org: string) => ({
  user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: null, email: "anna@a.example" },
  org: { id: org, name: org === A1 ? "Shop One" : "Shop Two" },
  expires_at: "2026-12-10T20:00:00Z",
  locked: false,
});
const noHumanCheck = () => Promise.reject(new Error("not used"));

function server(loseSwitchAnswer = false, apply = true) {
  let current = A1;
  const sent: string[] = [];
  const answer = (status: number, body: unknown, tag: string | null = tagOf(current)) => {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (tag !== null) h["Levyrail-Session"] = tag;
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: h }));
  };
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    const path = (url instanceof Request ? url.url : url.toString()).split("?")[0] ?? "";
    const method = init?.method ?? "GET";
    sent.push(`${method} ${path}`);
    if (path === "/v1/session") return answer(200, session(current));
    if (path === "/v1/clients")
      return answer(200, {
        clients: [
          { id: A1, name: "Shop One", current: current === A1 },
          { id: A2, name: "Shop Two", current: current === A2 },
        ],
      });
    if (path === "/v1/session/client" && method === "POST") {
      const body = typeof init?.body === "string" ? init.body : "{}";
      if (apply) current = (JSON.parse(body) as { client_id: string }).client_id;
      if (loseSwitchAnswer) return Promise.reject(new TypeError("network"));
      return answer(200, { ...session(current), csrf_token: "t2" });
    }
    if (path === "/v1/actions") {
      const row =
        current === A1
          ? action(ACTION_A1, SITE_A, HASH_A).status
          : action(ACTION_B1, SITE_B, HASH_B).status;
      return answer(200, { data: [row], next_cursor: null });
    }
    return Promise.reject(new TypeError("network"));
  };
  return {
    client: createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf"),
    sent,
  };
}

describe("switching client in the dashboard", () => {
  it("shows the chosen client's approvals and nothing of the client before", async () => {
    const s = server();
    render(<App client={s.client} humanCheck={noHumanCheck} />);
    await screen.findByText(SITE_A, { selector: "td" });
    expect(document.body.textContent).toContain("Shop One");

    fireEvent.click(screen.getByRole("button", { name: "Clients" }));
    fireEvent.change(await screen.findByRole("combobox", { name: "Client" }), {
      target: { value: A2 },
    });

    await screen.findByText(SITE_B, { selector: "td" });
    expect(document.body.textContent).toContain("Shop Two");
    for (const ofA1 of [SITE_A, ACTION_A1, "Shop One"])
      expect(document.body.innerHTML).not.toContain(ofA1);
    expect(window.location.pathname).toBe("/approvals");
    expect(s.sent.filter((r) => r === "POST /v1/session/client")).toHaveLength(1);
    expect(document.activeElement?.tagName).toBe("MAIN");
  });

  it("the switch was applied but its answer was lost: the app asks again and shows only A2", async () => {
    const s = server(true);
    render(<App client={s.client} humanCheck={noHumanCheck} />);
    await screen.findByText(SITE_A, { selector: "td" });
    fireEvent.click(screen.getByRole("button", { name: "Clients" }));
    fireEvent.change(await screen.findByRole("combobox", { name: "Client" }), {
      target: { value: A2 },
    });
    await screen.findByText(SITE_B, { selector: "td" });
    for (const ofA1 of [SITE_A, ACTION_A1, "Shop One"])
      expect(document.body.innerHTML).not.toContain(ofA1);
    expect(s.sent.filter((r) => r === "POST /v1/session/client")).toHaveLength(1);
    expect(document.activeElement?.tagName).toBe("MAIN");
  });

  it("a page load asks nothing more than before: the list is read when the picker is opened", async () => {
    const s = server();
    render(<App client={s.client} humanCheck={noHumanCheck} />);
    await screen.findByText(SITE_A, { selector: "td" });
    expect(s.sent).not.toContain("GET /v1/clients");
    fireEvent.click(screen.getByRole("button", { name: "Clients" }));
    await screen.findByRole("combobox", { name: "Client" });
    expect(s.sent.filter((r) => r === "GET /v1/clients")).toHaveLength(1);
  });

  it("no answer and the switch was not applied: the page stays, the focus goes back to the list", async () => {
    const s = server(true, false);
    render(<App client={s.client} humanCheck={noHumanCheck} />);
    await screen.findByText(SITE_A, { selector: "td" });
    fireEvent.click(screen.getByRole("button", { name: "Clients" }));
    fireEvent.change(await screen.findByRole("combobox", { name: "Client" }), {
      target: { value: A2 },
    });
    await screen.findByText(/No usable answer arrived/);
    await new Promise((r) => setTimeout(r, 0));
    expect(s.sent.filter((r) => r === "GET /v1/session").length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).toContain("Shop One");
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Client" }));
  });
});
