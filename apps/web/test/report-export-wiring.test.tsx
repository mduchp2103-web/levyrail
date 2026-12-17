import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import { createReportExportApi, exportAnswerOf, sessionRole } from "../src/report-export.js";
import type { MonthlyReport } from "../src/report.js";

/**
 * The audit export wired to `GET /v1/report/export?month=YYYY-MM` (ADR-027 §2.7, AC-S3 to S5)
 * through the session's client: the CSRF header, the bytes as sent (the BOM kept), the problems
 * read into the closed outcomes, and the button only for an admin or an owner the session names.
 * Two orgs on two sites.
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const BOM = "\uFEFF";
const CSV = `${BOM}"action_id","created_at"\r\n"x","2026-12-03T10:00:00Z"`;
const MONTH = "2026-12";
type Seen = { path: string; csrf: string | null; method: string };

function client(answer: (path: string) => Promise<Response>) {
  const seen: Seen[] = [];
  const c = createApiClient(
    (url, init) => {
      const path = url instanceof Request ? url.url : url.toString();
      seen.push({
        path,
        method: init?.method ?? "GET",
        csrf: new Headers(init?.headers).get("X-CSRF-Token"),
      });
      return answer(path);
    },
    () => "__Host-levyrail_csrf=t-a",
  );
  return { c, seen };
}
const csv = (body: string, type = "text/csv; charset=utf-8") =>
  Promise.resolve(new Response(body, { status: 200, headers: { "Content-Type": type } }));
const problem = (status: number, body: object, headers: Record<string, string> = {}) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/problem+json", ...headers },
    }),
  );

describe("the export call (session client, file mode)", () => {
  it("asks the month with the CSRF header and keeps the file's bytes, BOM included", async () => {
    const { c, seen } = client(() => csv(CSV));
    const a = await createReportExportApi(c).exportMonth(MONTH);
    expect(seen).toEqual([{ path: "/v1/report/export?month=2026-12", method: "GET", csrf: "t-a" }]);
    expect(a.kind).toBe("file");
    if (a.kind !== "file") return;
    expect(a.filename).toBe("levyrail-actions-2026-12.csv");
    const bytes = new Uint8Array(await a.blob.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)).toBe(CSV);
  });

  it("a 200 that is not CSV (a proxy's page, JSON) downloads nothing", async () => {
    for (const type of ["text/html", "application/json", "text/csvx", ""]) {
      const { c } = client(() => csv("<!doctype html>", type));
      expect(await createReportExportApi(c).exportMonth(MONTH)).toEqual({ kind: "failed" });
    }
  });

  it("a month of another form is not asked", async () => {
    const { c, seen } = client(() => csv(CSV));
    expect(await createReportExportApi(c).exportMonth("2026-13")).toEqual({ kind: "failed" });
    expect(seen).toEqual([]);
  });

  it.each([
    [
      "429 with Retry-After",
      () => problem(429, { code: "rate_limited" }, { "Retry-After": "120" }),
      { kind: "rate_limited", retryAfterSeconds: 120 },
    ],
    [
      "429 with a date",
      () =>
        problem(429, { code: "rate_limited" }, { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" }),
      { kind: "rate_limited", retryAfterSeconds: null },
    ],
    [
      "422 export_too_large",
      () => problem(422, { code: "export_too_large", rows: 61234 }),
      { kind: "too_large", rows: 61234 },
    ],
    [
      "422 export_too_large with an unreadable count",
      () => problem(422, { code: "export_too_large", rows: "61234" }),
      { kind: "refused", status: 422, code: "export_too_large" },
    ],
    [
      "403 insufficient_role",
      () => problem(403, { code: "insufficient_role", required_role: "admin" }),
      { kind: "refused", status: 403, code: "insufficient_role" },
    ],
    ["500", () => problem(500, { code: "internal" }), { kind: "failed" }],
    ["no answer", () => Promise.reject(new TypeError("network")), { kind: "failed" }],
  ])("%s", async (_, answer, expected) => {
    const { c } = client(answer);
    expect(await createReportExportApi(c).exportMonth(MONTH)).toEqual(expected);
  });

  it("an error that is not a problem is nothing downloaded", () => {
    expect(exportAnswerOf(new Error("x"))).toEqual({ kind: "failed" });
    expect(exportAnswerOf(new ApiProblem({ status: 404, code: "unknown" }))).toEqual({
      kind: "failed",
    });
  });

  it("a JSON request's problem gains nothing it was not sent", async () => {
    const { c } = client(() => problem(409, { code: "conflict" }));
    await expect(c.request("POST", "/v1/x", {})).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof ApiProblem &&
        JSON.stringify(e.problem) === JSON.stringify({ status: 409, code: "conflict" }),
    );
  });
});

describe("sessionRole", () => {
  it("the role the session answer names, or null", () => {
    const s = (role?: unknown) => ({ user: { id: "u", email: "a@a.example", role }, org: {} });
    expect(sessionRole(s("admin"))).toBe("admin");
    expect(sessionRole(s("owner"))).toBe("owner");
    expect(sessionRole(s("viewer"))).toBe("viewer");
    expect(sessionRole(s())).toBe(null);
    expect(sessionRole(s("root"))).toBe(null);
    expect(sessionRole(null)).toBe(null);
  });
});

describe("the button on the report page (AC-S3)", () => {
  const report = (org: "a" | "b"): MonthlyReport => ({
    month: MONTH,
    generated_at: "2026-12-17T12:00:00Z",
    totals: {
      proposed: org === "a" ? 2 : 1,
      approved_by_person: 0,
      refused_by_person: 0,
      refused_by_policy: 0,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      in_progress: 0,
      succeeded_by_evidence: { verified: 0, observed: 0, self_reported: 0 },
    },
    cost: [],
    x402_payments: [],
    budget: null,
    rows: [],
    more: false,
  });
  const session = (org: "a" | "b", role?: string) => ({
    user: {
      id: `u-${org}`,
      display_name: null,
      email: `x@${org}.example`,
      ...(role === undefined ? {} : { role }),
    },
    org: { id: `org-${org}`, name: `Client ${org.toUpperCase()}` },
    expires_at: "2030-01-01T00:00:00Z",
  });
  function open(org: "a" | "b", role?: string) {
    window.history.replaceState(null, "", "/report");
    const json = (body: unknown) =>
      Promise.resolve(
        new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }),
      );
    const { c } = client((path) => {
      if (path === "/v1/session") return json(session(org, role));
      if (path.startsWith("/v1/report?month=")) return json(report(org));
      return new Promise<Response>(() => undefined);
    });
    render(<App client={c} humanCheck={() => Promise.reject(new Error("unused"))} />);
  }
  const button = () => screen.queryByRole("button", { name: "Download CSV for this month" });

  it.each([
    ["a", "admin"],
    ["b", "owner"],
  ] as const)("org %s, %s: shown", async (org, role) => {
    open(org, role);
    await screen.findByRole("heading", { level: 1, name: "Monthly report" });
    await waitFor(() => {
      expect(button()).not.toBe(null);
    });
  });

  it.each([
    ["a", "viewer"],
    ["b", "approver"],
    ["a", undefined],
  ] as const)("org %s, %s: not shown", async (org, role) => {
    open(org, role);
    await screen.findByRole("heading", { level: 1, name: "Monthly report" });
    await screen.findByRole("heading", { level: 2, name: "Cost" });
    expect(button()).toBe(null);
  });
});
