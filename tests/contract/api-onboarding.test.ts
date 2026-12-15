// `GET /v1/onboarding` (docs/api-spec-v1.md §4.17; C5's proposal (B), #278 7604429261, interface
// 7617157475): six booleans, all present, nothing else. `planned` until its route is served.
import { OnboardingResponse } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec, specTable } from "./doc.js";

const STEPS = [
  "agent_key",
  "agent_called",
  "sandbox_action",
  "person_decided",
  "chat_connected",
  "policy_published",
] as const;
const all = (v: boolean) => Object.fromEntries(STEPS.map((k) => [k, v]));
const ok = (v: unknown) => OnboardingResponse.safeParse(v).success;

describe("GET /v1/onboarding", () => {
  it("is six booleans under `steps`, in any combination", () => {
    expect(OnboardingResponse.safeParse({ steps: all(false) }).error).toBeUndefined();
    expect(ok({ steps: all(true) })).toBe(true);
    expect(ok({ steps: { ...all(false), sandbox_action: true } })).toBe(true);
  });

  it("refuses a missing step, an unknown step, a non-boolean and anything beside `steps`", () => {
    for (const k of STEPS) {
      const rest = Object.fromEntries(STEPS.filter((x) => x !== k).map((x) => [x, true]));
      expect(ok({ steps: rest }), k).toBe(false);
      for (const bad of [null, 1, "true", undefined])
        expect(ok({ steps: { ...all(true), [k]: bad } }), `${k}=${String(bad)}`).toBe(false);
    }
    expect(ok({ steps: { ...all(true), billing_set: true } })).toBe(false);
    expect(ok({ steps: all(true), org_id: "01900000-0000-7000-8000-0000000000a1" })).toBe(false);
    expect(ok({})).toBe(false);
    expect(ok(all(true))).toBe(false);
  });

  it("the spec's example and step table match the contract", () => {
    const spec = loadSpec();
    const section = spec.slice(spec.indexOf("### 4.17 "));
    const json = /```json\n([\s\S]*?)\n```/.exec(section)?.[1] ?? "";
    expect(OnboardingResponse.safeParse(JSON.parse(json)).error).toBeUndefined();
    const rows = specTable(
      spec,
      "### 4.17 `GET /v1/onboarding` — the first-run checklist (`implemented`)",
    );
    expect(rows.slice(1).map((r) => r[0]?.replace(/`/g, ""))).toEqual([...STEPS]);
  });

  it("is an implemented dashboard read of a session, answered by OnboardingResponse", () => {
    const op = loadDoc().paths["/v1/onboarding"]?.get as Record<string, unknown> | undefined;
    expect(op?.["operationId"]).toBe("getOnboarding");
    expect(op?.["x-levyrail-status"]).toBe("implemented");
    expect(op?.["x-levyrail-audience"]).toBe("dashboard");
    expect(op?.["security"]).toEqual([{ sessionCookie: [] }]);
    expect(op?.["parameters"]).toBeUndefined();
    expect(JSON.stringify(op?.["responses"])).toContain(
      '"#/components/schemas/OnboardingResponse"',
    );
    expect(Object.keys(loadDoc().paths["/v1/onboarding"] ?? {})).toEqual(["get"]);
  });

  it("says the same refusals in the spec and the OpenAPI document, and keeps the index row", () => {
    const op = loadDoc().paths["/v1/onboarding"]?.get as
      { responses: Record<string, { description?: string }> } | undefined;
    expect(Object.keys(op?.responses ?? {}).sort()).toEqual(
      ["200", "400", "401", "403", "429", "default"].sort(),
    );
    const forbidden = op?.responses["403"]?.description ?? "";
    for (const code of ["wrong_principal_kind", "session_required", "account_locked"])
      expect(forbidden).toContain(code);
    expect(op?.responses["400"]?.description).toContain("ambiguous_credentials");

    const spec = loadSpec();
    const section = spec.slice(spec.indexOf("### 4.17 "), spec.indexOf("## 5. Still open"));
    const flat = section.replace(/\s+/g, " ");
    for (const s of [
      "`403 wrong_principal_kind`",
      "`403 session_required`",
      "`400 ambiguous_credentials`",
      "`org_id = <session org>`",
      "version **2 or later**",
    ])
      expect(flat).toContain(s);
    const index = specTable(spec, "## 2. Endpoint index").find((r) =>
      r[0]?.includes("GET /v1/onboarding"),
    );
    expect(index?.slice(1, 4)).toEqual(["session", "–", "`implemented`"]);
  });
});
