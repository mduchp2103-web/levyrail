// ADR-027 §2.7 (spec §4.12b): what `GET /v1/report/export` answers to a key, as the route serves it
// (`apps/api/src/routes/report-export.ts`, `routes/signed-in.ts`).
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec } from "./doc.js";

type Obj = Record<string, unknown>;
const responses = () =>
  ((loadDoc().paths["/v1/report/export"] as Record<string, Obj> | undefined)?.get?.["responses"] ??
    {}) as Record<string, Obj>;

describe("GET /v1/report/export: refusals as served", () => {
  it("names wrong_principal_kind for an agent key and session_required for a person's key", () => {
    const d = String(responses()["403"]?.["description"]);
    expect(d).toContain("wrong_principal_kind (an agent key)");
    expect(d).toContain("session_required (a person's key)");
  });

  it("says the same in the spec", () => {
    const spec = loadSpec();
    const t = spec
      .slice(spec.indexOf("### 4.12b "), spec.indexOf("### 4.13 "))
      .replace(/\s+/g, " ");
    expect(t).toContain(
      "an agent key is `403 wrong_principal_kind` and a person's key `403 session_required`",
    );
  });
});
