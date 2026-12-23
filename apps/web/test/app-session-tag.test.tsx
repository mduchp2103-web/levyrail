import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { action, ACTION_A1, HASH_A, ORG_A, ORG_B, SITE_A } from "./fixtures.js";

// ADR-005 §9 (#340), hard rule 16: tab 1 shows org A; tab 2 signs in as org B, so the shared
// cookie is B's. B's answer to tab 1 must not be drawn under A's name.

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/approvals");
});

const TAGS = { a: "A".repeat(43), b: "B".repeat(43) };
const PEOPLE = {
  a: { org: ORG_A, name: "Anna", email: "anna@a.example" },
  b: { org: ORG_B, name: "Boris", email: "boris@b.example" },
};
const json = (status: number, body: unknown, tag?: string) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...(tag ? { "Levyrail-Session": tag } : {}) },
  });
const noHumanCheck = () => Promise.reject(new Error("not used"));

function cookieJar() {
  const jar = { who: "a" as "a" | "b", sessionAsks: 0, release: null as (() => void) | null };
  let hold: Promise<void> | null = null;
  const fetchImpl = async (url: RequestInfo | URL) => {
    const path = (url instanceof Request ? url.url : url.toString()).split("?")[0] ?? "";
    const p = PEOPLE[jar.who];
    const tag = TAGS[jar.who];
    if (path === "/v1/session") {
      jar.sessionAsks += 1;
      if (jar.sessionAsks > 1 && hold) await hold;
      return json(
        200,
        {
          user: { id: `u-${p.org}`, display_name: p.name, email: p.email },
          org: { id: p.org, name: `Client ${p.name}` },
          expires_at: "2026-12-01T08:00:00Z",
          locked: false,
        },
        tag,
      );
    }
    if (path === "/v1/actions")
      return json(
        200,
        { data: [action(ACTION_A1, SITE_A, HASH_A).status], next_cursor: null },
        tag,
      );
    if (path === "/v1/api-keys")
      return json(
        200,
        {
          data: [
            {
              id: `k-${jar.who}`,
              prefix: `lev_${jar.who}_secretish`,
              kind: "human",
              user: { id: `u-${p.org}`, display_name: p.name },
              scopes: [],
              created_at: "2026-12-01T00:00:00Z",
              revoked_at: null,
            },
          ],
          next_cursor: null,
        },
        tag,
      );
    return Promise.reject(new TypeError("network"));
  };
  return {
    jar,
    holdSessionAnswer: () => {
      hold = new Promise<void>((resolve) => {
        jar.release = resolve;
      });
    },
    client: createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf"),
  };
}

describe("app shell: the cookie becomes another tenant's while a screen is open", () => {
  it("never draws org B's rows under org A's name; the shell then shows org B", async () => {
    const { jar, client, holdSessionAnswer } = cookieJar();
    render(<App client={client} humanCheck={noHumanCheck} />);
    await screen.findByText(SITE_A, { selector: "td" });
    screen.getByText(/Signed in as anna@a\.example/);

    jar.who = "b"; // tab 2 signed in as B: the next request carries B's cookie
    holdSessionAnswer();
    fireEvent.click(screen.getByRole("link", { name: "API keys" }));
    await waitFor(() => {
      expect(jar.sessionAsks).toBe(2); // the dropped answer made the tab ask who is signed in
    });
    // B's answer has arrived and is held: nothing of B is on the page, A's name is not claimed.
    expect(document.body.innerHTML).not.toContain("lev_b_secretish");
    expect(document.body.innerHTML).not.toContain("boris@b.example");

    jar.release?.();
    await screen.findByText(/Signed in as boris@b\.example/);
    for (const ofA of ["anna@a.example", "Client Anna", SITE_A, ACTION_A1])
      expect(document.body.innerHTML).not.toContain(ofA);
    await screen.findByText(/lev_b_secretish/); // B's own screen, asked again under B's tag
  });
});
