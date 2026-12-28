import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const noHumanCheck = () => Promise.reject(new Error("not used"));
const session = (org: string) => ({
  user: { id: `u-${org}`, display_name: org, email: `${org}@example.com` },
  org: { id: `org-${org}`, name: `Client ${org}` },
  expires_at: "2026-12-01T08:00:00Z",
  locked: false,
});

/** A real client over a scripted server: "METHOD /path" → its answer (or never, if pending). */
function client(answers: Record<string, () => Response | Promise<Response>>) {
  return createApiClient(
    (url, init) => {
      const key = `${init?.method ?? "GET"} ${url instanceof Request ? url.url : url.toString()}`;
      const answer = answers[key];
      return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError("network"));
    },
    () => "__Host-levyrail_csrf=csrf",
  );
}

/**
 * axe (landmark-one-main, page-has-heading-one): every view has exactly one main landmark and
 * exactly one level-1 heading, and the status or alert of the view stays inside that landmark.
 */
function expectPage(heading: string) {
  const mains = screen.getAllByRole("main");
  expect(mains).toHaveLength(1);
  const h1s = screen.getAllByRole("heading", { level: 1 });
  expect(h1s.map((h) => h.textContent)).toEqual([heading]);
  return within(mains[0] as HTMLElement);
}

describe("public receipt route: a page with a landmark and a heading in every state", () => {
  const open = (path: string, answers: Record<string, () => Response | Promise<Response>>) => {
    window.history.replaceState(null, "", path);
    render(<Root client={client(answers)} humanCheck={noHumanCheck} />);
  };

  it("while loading", () => {
    open("/r/pub_1", { "GET /public/receipts/pub_1": () => new Promise<Response>(() => {}) });
    const main = expectPage("Public receipt");
    expect(main.getByRole("status").textContent).toBe("Loading…");
  });

  it("not found keeps the API's one sentence", async () => {
    open("/r/nope", { "GET /public/receipts/nope": () => json(404, { code: "not_found" }) });
    const alert = await screen.findByRole("alert");
    const main = expectPage("Public receipt");
    expect(main.getByRole("alert")).toBe(alert);
    expect(alert.textContent).toBe("Not found. This receipt does not exist or is not public.");
  });

  it("a failed read keeps its sentence and is not called the receipt", async () => {
    open("/r/pub_1", { "GET /public/receipts/pub_1": () => json(500, { code: "internal" }) });
    await screen.findByRole("alert");
    const main = expectPage("Public receipt");
    expect(main.getByRole("alert").textContent).toBe("Could not load the receipt.");
    expect(screen.queryByRole("heading", { name: "Levyrail receipt" })).toBeNull();
  });

  it("a path that is not one public id", () => {
    open("/r/a/b", {});
    const main = expectPage("Public receipt");
    expect(main.getByRole("alert").textContent).toBe(
      "Not found. This receipt does not exist or is not public.",
    );
  });

  it("the shown receipt still has one landmark and its own heading", async () => {
    open("/r/pub_1", {
      "GET /public/receipts/pub_1": () =>
        json(200, {
          schema: "levyrail.public_receipt.v1",
          action_id: "00000000-0000-4000-8000-000000000a01",
          type: "cms.publish_post",
          snapshot: { hash: "a".repeat(64) },
          verification: {
            checks: [{ check: "public_url", result: "pass", checked_at: "2026-12-01T00:00:01Z" }],
          },
        }),
    });
    await screen.findByRole("heading", { name: "Levyrail receipt" });
    expectPage("Levyrail receipt");
  });

  it("the development notice sits in a landmark of its own, outside main", () => {
    window.history.replaceState(null, "", "/r/a/b");
    render(<Root client={client({})} notice="FAKE DATA" humanCheck={noHumanCheck} />);
    const aside = screen.getByRole("complementary", { name: "Development notice" });
    expect(within(aside).getByRole("note").textContent).toBe("FAKE DATA");
    expect(screen.getByRole("main").contains(aside)).toBe(false);
  });
});

describe("views outside the signed-in screens: one landmark, one heading", () => {
  const open = (answers: Record<string, () => Response | Promise<Response>>) => {
    render(<App client={client(answers)} humanCheck={noHumanCheck} />);
  };

  it("while the session is asked", () => {
    open({ "GET /v1/session": () => new Promise<Response>(() => {}) });
    const main = expectPage("Levyrail");
    expect(main.getByRole("status").textContent).toBe("Loading…");
  });

  it("the API cannot be reached", async () => {
    open({});
    await screen.findByRole("alert");
    const main = expectPage("Levyrail");
    expect(main.getByRole("alert").textContent).toBe("Could not reach Levyrail.");
    main.getByRole("button", { name: "Try again" });
  });

  it("a locked account", async () => {
    open({ "GET /v1/session": () => json(403, { code: "account_locked" }) });
    await screen.findByRole("alert");
    const main = expectPage("Levyrail");
    expect(main.getByRole("alert").textContent).toBe("This account is locked. Contact support.");
  });

  it("signed out: the sign-in form is in the landmark", async () => {
    open({ "GET /v1/session": () => json(401, { code: "unauthorized" }) });
    await screen.findByRole("button", { name: "Send sign-in link" });
    const main = expectPage("Sign in to Levyrail");
    main.getByRole("textbox", { name: "E-mail" });
  });

  it("the sign-in link page, with its answer as an alert", async () => {
    window.history.replaceState(null, "", "/auth/callback#token=t");
    open({
      "GET /v1/session": () => json(401, { code: "unauthorized" }),
      "POST /v1/auth/magic-link/verify": () => json(400, { code: "invalid_token" }),
    });
    const alert = await screen.findByRole("alert");
    const main = expectPage("Sign in to Levyrail");
    expect(main.getByRole("alert")).toBe(alert);
    expect(alert.textContent).toBe(
      "This sign-in link is invalid, expired or already used. Please request a new one.",
    );
  });

  it.each(["a", "b"])("an unknown path in workspace %s says so in its one heading", async (org) => {
    window.history.replaceState(null, "", "/nowhere");
    open({ "GET /v1/session": () => json(200, session(org)) });
    await screen.findByRole("link", { name: "Back to approvals" });
    const main = expectPage("Page not found");
    main.getByRole("link", { name: "Back to approvals" });
    expect(screen.getByText(`Signed in as ${org}@example.com · Client ${org}`)).toBeTruthy();
  });
});
