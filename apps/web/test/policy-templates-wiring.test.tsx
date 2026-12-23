import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POLICY_TEMPLATES } from "@levyrail/contracts/api";
import { App } from "../src/App.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import { createPolicySaveApi, type PolicyApi, type PublishedPolicy } from "../src/policy.js";
import type { PolicyPreviewApi } from "../src/policy-preview.js";
import { liveCatalog, liveDescribe } from "../src/policy-templates-live.js";
import { TemplateReview } from "../src/TemplateReview.js";

/**
 * The templates screen (ADR-026 §2.6) publishes with `PUT /v1/policy`, a `planned` route: it is
 * mounted, linked and titled only when `VITE_POLICY_TEMPLATES` is "1". With the flag on it uses the
 * contract package's own catalog and `describePolicy`, and sends `if_version` from the version it
 * read. Two workspaces on two sites: each save names its own version and its own hosts.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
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
const doc = (ruleId: string) => ({
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: [{ id: ruleId, effect: "DENY", when: { action_type: ["payment.*"] } }],
});
const POLICIES = {
  a: {
    version: 4,
    document: doc("a-no-pay"),
    document_hash: "a".repeat(64),
    created_at: "2026-12-01T00:00:00Z",
  },
  b: {
    version: 9,
    document: doc("b-no-pay"),
    document_hash: "b".repeat(64),
    created_at: "2026-12-02T00:00:00Z",
  },
};
const SITES = { a: "blog-a.example", b: "shop-b.example" };
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );

interface Sent {
  key: string;
  body: unknown;
  csrf: string | null;
}

function open(path: string, account: "a" | "b") {
  window.history.replaceState(null, "", path);
  const sent: Sent[] = [];
  const client = createApiClient(
    (url, init) => {
      const key = `${init?.method ?? "GET"} ${new URL(url instanceof Request ? url.url : url, "http://x").pathname}`;
      const headers = new Headers(init?.headers);
      sent.push({
        key,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        csrf: headers.get("X-CSRF-Token"),
      });
      if (key === "GET /v1/session") return json(200, SESSIONS[account]);
      if (key === "GET /v1/policy") return json(200, POLICIES[account]);
      if (key === "POST /v1/policy/preview") return json(503, { code: "unavailable" });
      if (key === "PUT /v1/policy")
        return json(201, {
          version: POLICIES[account].version + 1,
          document_hash: "c".repeat(64),
          created_at: "2026-12-17T00:00:00Z",
        });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf-token",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return sent;
}

describe("templates screen behind VITE_POLICY_TEMPLATES", () => {
  it("flag off: no nav link, the page is not found, and no policy route is asked", async () => {
    const sent = open("/policies/templates", "a");
    await screen.findByRole("heading", { name: "Page not found" });
    expect(screen.queryByRole("link", { name: "Policy templates" })).toBeNull();
    expect(sent.map((s) => s.key)).not.toContain("GET /v1/policy");
    await waitFor(() => {
      expect(document.title).toBe("Page not found · Levyrail");
    });
  });

  it("flag on: a link, the title, and every current template of the contract's catalog", async () => {
    vi.stubEnv("VITE_POLICY_TEMPLATES", "1");
    open("/policies/templates", "a");
    await screen.findByRole("heading", { name: "Policy templates", level: 2 });
    expect(screen.getByRole("link", { name: "Policy templates" }).getAttribute("href")).toBe(
      "/policies/templates",
    );
    for (const t of POLICY_TEMPLATES.filter((x) => x.current))
      expect(screen.getByRole("button", { name: t.title })).toBeTruthy();
    await waitFor(() => {
      expect(document.title).toBe("Policy templates · Policies · Levyrail");
    });
  });

  it("each template is one row that names what it needs; the review has one primary action (C12, #1541)", async () => {
    vi.stubEnv("VITE_POLICY_TEMPLATES", "1");
    open("/policies/templates", "a");
    const choose = await screen.findByRole("button", { name: "For WordPress posts" });
    // The row holds the name and what it needs; the button is described by the second line.
    const row = choose.closest("li") as HTMLElement;
    expect(row.className).toContain("template-choice");
    const needs = document.getElementById(choose.getAttribute("aria-describedby") ?? "");
    expect(needs?.textContent.trim()).toBe("Needs hosts.");
    expect(row.contains(needs)).toBe(true);
    fireEvent.click(choose);
    fireEvent.change(screen.getByRole("textbox", { name: /Hosts, one per line/ }), {
      target: { value: SITES.a },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review the new policy" }));
    const save = await screen.findByRole("button", { name: "Save as the new policy" });
    const back = screen.getByRole("button", { name: "Change the template" });
    expect(save.className).toContain("lr-btn--primary");
    expect(back.className).toContain("lr-btn--secondary");
    expect(document.querySelectorAll(".templates-page .lr-btn--primary")).toHaveLength(1);
    expect(save.parentElement).toBe(back.parentElement);
    expect(save.parentElement?.className).toContain("template-actions");
  });

  for (const account of ["a", "b"] as const)
    it(`workspace ${account}: one PUT with its own if_version, its own hosts, and the CSRF token`, async () => {
      vi.stubEnv("VITE_POLICY_TEMPLATES", "1");
      const sent = open("/policies/templates", account);
      fireEvent.click(await screen.findByRole("button", { name: "For WordPress posts" }));
      fireEvent.change(screen.getByRole("textbox", { name: /Hosts, one per line/ }), {
        target: { value: SITES[account] },
      });
      fireEvent.click(screen.getByRole("button", { name: "Review the new policy" }));
      const save = await screen.findByRole("button", { name: "Save as the new policy" });
      // The current text is the contract's own reading of this workspace's version.
      await screen.findByText(`Now: version ${String(POLICIES[account].version)}`);
      await waitFor(() => {
        expect(save.hasAttribute("disabled")).toBe(false);
      });
      fireEvent.click(save);
      await screen.findByText(new RegExp(`version ${String(POLICIES[account].version + 1)}`));
      const puts = sent.filter((s) => s.key === "PUT /v1/policy");
      expect(puts).toHaveLength(1);
      expect(puts[0]?.csrf).toBe("csrf-token");
      expect(puts[0]?.body).toEqual({
        if_version: POLICIES[account].version,
        document: {
          schema: "levyrail.policy.v1",
          default: "DENY",
          rules: [
            {
              id: "tpl-wp-ask",
              effect: "REQUIRE_APPROVAL",
              when: { action_type: ["cms.*"], target: { hosts: [SITES[account]] } },
            },
          ],
        },
      });
      expect(document.body.textContent).not.toContain(SITES[account === "a" ? "b" : "a"]);
    });
});

describe("createPolicySaveApi", () => {
  it("a 2xx it cannot read is an unknown outcome, never a success", async () => {
    const api = createPolicySaveApi(
      createApiClient(
        () => json(201, { version: "5" }),
        () => "__Host-levyrail_csrf=t",
      ),
    );
    const err: unknown = await api.putPolicy(4, doc("x")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiProblem);
    expect((err as ApiProblem).problem.code).toBe("invalid_response");
  });

  it("a refusal reaches the caller as given", async () => {
    const api = createPolicySaveApi(
      createApiClient(
        () => json(409, { code: "policy_version_conflict" }),
        () => "__Host-levyrail_csrf=t",
      ),
    );
    const err: unknown = await api.putPolicy(null, doc("x")).catch((e: unknown) => e);
    expect((err as ApiProblem).problem).toEqual({ status: 409, code: "policy_version_conflict" });
  });
});

describe("liveDescribe", () => {
  it("is the contract's reading; a document it cannot parse says so, nothing else", () => {
    expect(liveDescribe(null).kind).toBe("no_policy");
    expect(liveDescribe(doc("r1")).kind).toBe("policy");
    expect(liveDescribe({ schema: "other" })).toEqual({
      kind: "no_policy",
      line: [{ kind: "text", value: "This document cannot be read here." }],
    });
  });

  it("liveCatalog renders with the contract's function", () => {
    expect(liveCatalog.render("ask-first.v1", {})).toEqual({
      ok: true,
      document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
    });
    expect(liveCatalog.render("nope.v1", {}).ok).toBe(false);
  });
});

describe("TemplateReview: two clicks in one turn (C9 nit on #1521)", () => {
  it("send one PUT", async () => {
    const putPolicy = vi.fn(
      () => new Promise<PublishedPolicy>(() => undefined), // never settles: the guard holds
    );
    const policy: PolicyApi = { getPolicy: () => Promise.resolve(POLICIES.a) } as PolicyApi;
    const preview = {
      previewPolicy: () => Promise.reject(new Error("not needed")),
    } as unknown as PolicyPreviewApi;
    const rendered = liveCatalog.render("ask-first.v1", {});
    if (!rendered.ok) throw new Error("the catalog must render ask-first");
    const template = liveCatalog.templates.find((t) => t.id === "ask-first.v1");
    if (template === undefined) throw new Error("ask-first must be in the catalog");
    render(
      <TemplateReview
        rendered={{ template, params: {}, document: rendered.document }}
        policy={policy}
        save={{ putPolicy }}
        preview={preview}
        describe={liveDescribe}
        onBack={() => undefined}
      />,
    );
    const save = await screen.findByRole("button", { name: "Save as the new policy" });
    await waitFor(() => {
      expect(save.hasAttribute("disabled")).toBe(false);
    });
    await act(async () => {
      fireEvent.click(save);
      fireEvent.click(save);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(putPolicy).toHaveBeenCalled();
    });
    await act(() => new Promise<void>((r) => setTimeout(r, 0)));
    expect(putPolicy).toHaveBeenCalledTimes(1);
  });
});
