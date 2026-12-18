// ADR-027 §2.7 (spec §4.12b): `GET /v1/report/export`, `implemented`: C2's route serves it (#1574), and
// its problem `422 export_too_large`. A session read of `admin` or above that asks for the CSRF
// token, bounded, recorded before it is sent.
import { PROBLEMS } from "../../packages/contracts/src/problem.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec, specTable } from "./doc.js";

type Obj = Record<string, unknown>;
const op = () =>
  (loadDoc().paths["/v1/report/export"] as Record<string, Obj & { responses: Obj }> | undefined)
    ?.get;
const text = (v: unknown) => JSON.stringify(v);

describe("export_too_large", () => {
  it("is a 422 that is not retryable", () => {
    expect(PROBLEMS.export_too_large).toMatchObject({ status: 422, retryable: false });
  });

  it("names its `rows` member in the OpenAPI problem", () => {
    const problem = loadDoc().components.schemas["Problem"] as
      { properties: Record<string, { type?: string; description?: string }> } | undefined;
    expect(problem?.properties["rows"]?.type).toBe("integer");
    expect(problem?.properties["rows"]?.description).toContain("export_too_large");
  });
});

describe("GET /v1/report/export in the OpenAPI document", () => {
  it("is an implemented dashboard read of a session that asks for the CSRF token", () => {
    const get = op();
    expect(get?.["operationId"]).toBe("exportMonthlyReport");
    expect(get?.["x-levyrail-status"]).toBe("implemented");
    expect(get?.["x-levyrail-audience"]).toBe("dashboard");
    expect(get?.["security"]).toEqual([{ sessionCookie: [] }]);
    expect(text(get?.["parameters"])).toContain('"X-CSRF-Token"');
    expect(text(get?.["parameters"])).toContain('"month"');
    expect(Object.keys(loadDoc().paths["/v1/report/export"] ?? {})).toEqual(["get"]);
  });

  it("states the headers of the file and every refusal", () => {
    const r = op()?.responses as Record<string, Obj> | undefined;
    const headers = text(r?.["200"]?.["headers"]);
    for (const h of [
      "text/csv; charset=utf-8",
      "no-store",
      "nosniff",
      "levyrail-actions-[0-9]{4}-(0[1-9]|1[0-2])",
    ])
      expect(headers, h).toContain(h);
    expect(String(r?.["400"]?.["description"])).toContain("validation_failed");
    for (const c of ["csrf_failed", "session_required", "insufficient_role", "account_locked"])
      expect(String(r?.["403"]?.["description"]), c).toContain(c);
    expect(String(r?.["422"]?.["description"])).toContain("export_too_large");
    expect(String(r?.["429"]?.["description"])).toContain("rate_limited");
    expect(String(r?.["503"]?.["description"])).toContain("nothing recorded or sent");
  });

  it("leaves GET /v1/report as it was", () => {
    const report = (loadDoc().paths["/v1/report"] as Record<string, Obj> | undefined)?.get;
    expect(report?.["x-levyrail-status"]).toBe("implemented");
    expect(text(report?.["parameters"])).not.toContain("X-CSRF-Token");
  });
});

describe("the spec (§4.12b, §4.15, §6.3b and the index)", () => {
  const spec = loadSpec();
  const flat = spec.replace(/\s+/g, " ");

  it("lists the route as implemented, session, CSRF", () => {
    const rows = specTable(spec, "## 2. Endpoint index").map((r) => r.slice(0, 4).join(" | "));
    expect(rows).toContain("`GET /v1/report/export` | session | CSRF | `implemented`");
  });

  it("states who, the bounds, the record, the safe cells and the money rules", () => {
    const section = spec.slice(spec.indexOf("### 4.12b "), spec.indexOf("### 4.13 "));
    const t = section.replace(/\s+/g, " ");
    for (const s of [
      "the role **`admin` or above**",
      "never a client from the query",
      "`422 export_too_large` with the member `rows`",
      "10 requests per org per hour",
      "commits it before the first byte",
      "an unknown cost is an empty amount with `cost_state` `pending`, never `0`",
      "gets a leading `'`, so no formula runs",
      "`Cache-Control: no-store`",
      "The file is not a receipt, an invoice or a signed record.",
    ])
      expect(t, s).toContain(s);
  });

  it("names weekly_report for email destinations, and the export as the exception of §6.3b", () => {
    expect(flat).toContain("and, on an `email` destination only, `weekly_report`");
    expect(flat).toContain(
      "Every member reads everything of the org, with one exception: the audit export `GET /v1/report/export` (§4.12b) is a bulk copy and needs `admin`.",
    );
  });
});
