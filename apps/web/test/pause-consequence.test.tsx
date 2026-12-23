// Second first-user walk (23/12): the Pause dialog said only that no new action is dispatched.
// Pausing is the workspace kill switch, which also revokes the tokens already issued, so an action
// that was running may end as UNKNOWN (Settings → Usage and kill switch says so). The dialog now
// says it too, before the person confirms, and it never claims a call in flight was halted (C9 B1
// on #2011): it opens with what is not dispatched, and says a call already started goes on. The
// Resume dialog is unchanged. Two orgs, the whole App on a stub.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { ORG_A, ORG_B } from "./fixtures.js";

const CONSEQUENCE =
  "Tokens already issued are revoked; an action that was running may end as UNKNOWN.";
const IN_FLIGHT = "Pausing cannot stop a call your agent has already started.";

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
  window.history.replaceState(null, "", "/approvals");
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/approvals");
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

function server(org: string, paused: boolean) {
  const fetchImpl = (url: RequestInfo | URL) => {
    const path = (url instanceof Request ? url.url : url.toString()).split("?")[0] ?? "";
    if (path.endsWith("/v1/session"))
      return Promise.resolve(
        json({
          user: { id: `u-${org}`, display_name: `User ${org}`, email: `user@${org}.example` },
          org: { id: org, name: `Client ${org.slice(-2)}` },
          expires_at: "2030-12-01T08:00:00Z",
          locked: false,
        }),
      );
    if (path.endsWith("/v1/kill-switch"))
      return Promise.resolve(
        json({
          org: { state: paused ? "on" : "off", since: paused ? "2026-12-20T10:00:00Z" : null },
          api_keys: [],
          global: { state: "off" },
        }),
      );
    if (path.endsWith("/v1/api-keys"))
      return Promise.resolve(json({ data: [], next_cursor: null }));
    return new Promise<Response>(() => undefined);
  };
  return createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf");
}

describe.each([ORG_A, ORG_B])("the Pause dialog (org %s)", (org) => {
  it("says what pausing does to actions already running", async () => {
    render(
      <App client={server(org, false)} humanCheck={() => Promise.reject(new Error("unused"))} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Pause all agents" }));
    const dialog = await screen.findByRole("dialog", { name: "Pause all agents?" });
    expect(dialog.textContent).toContain(CONSEQUENCE);
  });

  it("never says a call in flight was stopped", async () => {
    render(
      <App client={server(org, false)} humanCheck={() => Promise.reject(new Error("unused"))} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Pause all agents" }));
    const dialog = await screen.findByRole("dialog", { name: "Pause all agents?" });
    expect(dialog.textContent).toContain(IN_FLIGHT);
    expect(dialog.textContent).toContain(
      "No new action of this workspace is dispatched until the agents are resumed.",
    );
    expect(dialog.textContent).not.toMatch(/Every agent of this workspace stops/);
  });

  it("the Resume dialog does not say it", async () => {
    render(
      <App client={server(org, true)} humanCheck={() => Promise.reject(new Error("unused"))} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Resume agents" }));
    const dialog = await screen.findByRole("dialog", { name: "Resume all agents?" });
    expect(within(dialog).queryByText(new RegExp(CONSEQUENCE.slice(0, 20)))).toBeNull();
  });
});
