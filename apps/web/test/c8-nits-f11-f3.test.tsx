import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, createApiClient } from "../src/api.js";
import { App } from "../src/App.js";
import { PolicyScreen } from "../src/PolicyScreen.js";
import type { PolicyApi, PolicyDocument, PolicyVersion } from "../src/policy.js";

/**
 * Two of C7's nits, with tests that were missing:
 * - #2798 (R10-F11): the signed-in app passes `clientSwitch`, so an action of another client,
 *   reached by its address, names the Clients switch. Two sessions, each asking for an id it
 *   cannot see.
 * - #2735 (R10-F3): an answer to the conflict's read that lands after the session changed writes
 *   nothing on the new session's form.
 */
afterEach(cleanup);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const session = (org: string) => ({
  user: { id: `u-${org}`, display_name: org, email: `${org}@${org}.example` },
  org: { id: `org-${org}`, name: `Client ${org.toUpperCase()}` },
  expires_at: "2099-01-01T08:00:00Z",
  locked: false,
});

describe.each(["a", "b"] as const)("#2798 nit, session %s: the route names the switch", (org) => {
  it("an action it cannot see, by its address", async () => {
    const id =
      org === "a" ? "00000000-0000-4000-8000-000000000b01" : "00000000-0000-4000-8000-000000000a01";
    window.history.replaceState(null, "", `/actions/${id}`);
    const answers: Record<string, () => Response> = {
      "GET /v1/session": () => json(200, session(org)),
      [`GET /v1/actions/${id}`]: () => json(404, { code: "not_found" }),
      [`GET /v1/actions/${id}/receipt`]: () => json(404, { code: "not_found" }),
    };
    const client = createApiClient(
      (url: RequestInfo | URL, init?: RequestInit) => {
        const key = `${init?.method ?? "GET"} ${url instanceof Request ? url.url : url.toString()}`;
        const answer = answers[key];
        return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError("network"));
      },
      () => "__Host-levyrail_csrf=csrf",
    );
    render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
    await screen.findByText(/To look there, switch with Clients in the menu\./);
  });
});

describe("#2735 nit: a conflict's read that lands after the session changed", () => {
  it("writes nothing on the new session's form", async () => {
    const DOC: PolicyDocument = {
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [],
    };
    const v3: PolicyVersion = {
      version: 3,
      document_hash: "b".repeat(64),
      created_at: "2026-12-02T10:00:00.000Z",
      document: DOC,
    };
    let release: (v: PolicyVersion) => void = () => undefined;
    let reads = 0;
    const api: PolicyApi = {
      getPolicy: () =>
        reads++ === 0
          ? Promise.resolve(v3)
          : new Promise<PolicyVersion>((r) => {
              release = r;
            }),
    };
    const conflict = () =>
      Promise.reject(new ApiProblem({ status: 409, code: "policy_version_conflict", title: "x" }));
    const { rerender } = render(<PolicyScreen api={api} publish={{ publishPolicy: conflict }} />);
    await screen.findByRole("button", { name: "Review before publishing" });
    fireEvent.change(screen.getByLabelText(/^Policy document/), {
      target: { value: JSON.stringify(DOC) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review before publishing" }));
    fireEvent.click(screen.getByRole("button", { name: "Publish this version" }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(reads).toBe(2);
    // Another session: a new publish api, while the conflict's read is still out.
    rerender(<PolicyScreen api={api} publish={{ publishPolicy: conflict }} />);
    await act(async () => {
      release({ ...v3, version: 4 });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).not.toContain("Not published");
  });
});
