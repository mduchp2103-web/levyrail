// The templates page says "a new version applies to new actions only" once, beside the save, not
// also at the top in other words (C12's nit on #1699). Two workspaces on two sites (rule 16).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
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
const POLICY = (version: number) => ({
  version,
  document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
  document_hash: "a".repeat(64),
  created_at: "2026-12-01T00:00:00Z",
});
const SITES = { a: "blog-a.example", b: "shop-b.example" };
const VERSIONS = { a: 4, b: 9 };
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );

function open(account: "a" | "b") {
  window.history.replaceState(null, "", "/policy/templates");
  const client = createApiClient(
    (url, init) => {
      const path = new URL(url instanceof Request ? url.url : url, "http://x").pathname;
      const key = `${init?.method ?? "GET"} ${path}`;
      if (key === "GET /v1/session") return json(200, SESSIONS[account]);
      if (key === "GET /v1/policy") return json(200, POLICY(VERSIONS[account]));
      if (key === "POST /v1/policy/preview") return json(503, { code: "unavailable" });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf-token",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
}

const said = () =>
  [...document.querySelectorAll(".templates-page p")].filter((p) =>
    /applies to new actions only/.test(p.textContent),
  );

describe("templates page: the new-actions line once, beside the save", () => {
  for (const account of ["a", "b"] as const)
    it(`workspace ${account}: one line, directly above the actions`, async () => {
      vi.stubEnv("VITE_POLICY_TEMPLATES", "1");
      open(account);
      fireEvent.click(
        await screen.findByRole("button", { name: "For WordPress posts" }, { timeout: 10_000 }),
      );
      fireEvent.change(screen.getByRole("textbox", { name: /Hosts, one per line/ }), {
        target: { value: SITES[account] },
      });
      fireEvent.click(screen.getByRole("button", { name: "Review the new policy" }));
      await screen.findByRole("button", { name: "Save as the new policy" });
      expect(screen.getByText(`Now: version ${String(VERSIONS[account])}`)).toBeTruthy();
      const lines = said();
      expect(lines).toHaveLength(1);
      expect(lines[0]?.nextElementSibling?.className).toContain("template-actions");
    });
});
