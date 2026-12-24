// Walk 13, W13-8 (C5, levyrail-ops #4 8036766186): a public receipt that failed to load (not a
// 404) has a "Try again" button that reads it again, and the "Page not found" page says in a
// sentence what happened. Two public ids stand for two organizations' receipts.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { App } from "../src/App.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

const PUBLIC = {
  schema: "levyrail.public_receipt.v1",
  action_id: "00000000-0000-4000-8000-000000000a01",
  type: "cms.publish_post",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "blog.example" },
  verification: {
    checks: [
      { check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" },
      { check: "rest_readback", result: "pass", checked_at: "2026-12-01T00:00:02Z" },
    ],
  },
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function open(path: string, answer: (n: number) => Response | null) {
  window.history.replaceState(null, "", path);
  let n = 0;
  const client = createApiClient(
    () => {
      const r = answer(++n);
      return r === null ? Promise.reject(new TypeError("network")) : Promise.resolve(r);
    },
    () => "",
  );
  render(<Root client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return () => n;
}

describe.each(["pub_a", "pub_b"])("public receipt %s that failed to load (W13-8)", (id) => {
  it("Try again reads it again and shows the receipt", async () => {
    const reads = open(`/r/${id}`, (n) => (n === 1 ? null : json(200, PUBLIC)));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Could not load the receipt.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("heading", { name: "Levyrail receipt" });
    expect(reads()).toBe(2);
  });

  it("a 404 is a final answer: no Try again", async () => {
    open(`/r/${id}`, () => json(404, { code: "not_found" }));
    await screen.findByText("Not found. This receipt does not exist or is not public.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

const SESSION = {
  user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: "Ann", email: "a@a.example" },
  org: { id: "00000000-0000-4000-8000-0000000000a1", name: "Workspace A" },
  expires_at: "2030-01-01T00:00:00Z",
};

// A loaded CI runner needs more than the 1 s and 5 s defaults for three renders in a row.
const SLOW = 8_000;

describe("the focus after Try again (review S1)", () => {
  it("goes to the alert after a second failure and to the heading after a success, never <body>", async () => {
    open("/r/pub_a", (n) => (n <= 2 ? null : json(200, PUBLIC)));
    await screen.findByRole("alert", {}, { timeout: SLOW });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(
      () => {
        expect(document.activeElement).toBe(screen.getByRole("alert"));
      },
      { timeout: SLOW },
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("heading", { name: "Levyrail receipt" }, { timeout: SLOW });
    await waitFor(
      () => {
        expect(document.activeElement).toBe(
          screen.getByRole("heading", { name: "Levyrail receipt" }),
        );
      },
      { timeout: SLOW },
    );
  }, 20_000);
});

describe("the Page not found page", () => {
  it("says what happened, beside its link", async () => {
    window.history.replaceState(null, "", "/no-such-page");
    const client = createApiClient(
      (url) => {
        const path = new URL(url instanceof Request ? url.url : url, "http://x").pathname;
        return path === "/v1/session"
          ? Promise.resolve(json(200, SESSION))
          : new Promise<Response>(() => undefined);
      },
      () => "__Host-levyrail_csrf=csrf",
    );
    render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
    await screen.findByRole("heading", { name: "Page not found" });
    expect(screen.getByText("There is no page at this address.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to approvals" })).toBeTruthy();
  });
});
