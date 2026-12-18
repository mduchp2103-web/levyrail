// `GET /public/metrics` and `POST /public/plan-reservations` (docs/api-spec-v1.md §6.6c; ADR-022
// §2, §4): no credential, no tenant, the website's routes. `planned` until their routes are served.
import {
  CONSENT_TEXT_VERSION_FORMAT,
  CONSENT_TEXT_VERSIONS,
  PlanReservationAccepted,
  PlanReservationRequest,
  PublicMetricsResponse,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec, specTable } from "./doc.js";

const KEYS = [
  "as_of",
  "outcomes_all_time",
  "outcomes_30d",
  "organizations_with_verified_action",
  "chain_verified_payments",
  "signed_receipts",
] as const;
const outcomes = { verified: 5, failed: 2, unknown: 1, not_checked: 0 };
const measured = {
  as_of: "2027-03-01T00:00:00Z",
  outcomes_all_time: outcomes,
  outcomes_30d: { verified: 0, failed: 0, unknown: 0, not_checked: 0 },
  organizations_with_verified_action: 10,
  chain_verified_payments: 0,
  signed_receipts: 7,
};
const unmeasured = {
  as_of: "2027-03-01T00:00:00Z",
  outcomes_all_time: null,
  outcomes_30d: null,
  organizations_with_verified_action: null,
  chain_verified_payments: null,
  signed_receipts: null,
};
const metricsOk = (v: unknown) => PublicMetricsResponse.safeParse(v).success;

const reservation = {
  email: "Someone@Example.com",
  plan: "plan_2",
  clients: 1,
  consent: true,
  consent_text_version: "plan-reservation-v0",
  human_check: "token",
};
const reserveOk = (v: unknown) => PlanReservationRequest.safeParse(v).success;

const op = (path: string, method: string) =>
  loadDoc().paths[path]?.[method] as
    (Record<string, unknown> & { responses: Record<string, { description?: string }> }) | undefined;

describe("GET /public/metrics", () => {
  it("is the snapshot with every key present: measured, or null below the threshold", () => {
    expect(PublicMetricsResponse.safeParse(measured).error).toBeUndefined();
    expect(PublicMetricsResponse.safeParse(unmeasured).error).toBeUndefined();
    // chain payments and signatures may be null on their own above the threshold
    expect(metricsOk({ ...measured, chain_verified_payments: null, signed_receipts: null })).toBe(
      true,
    );
    expect(metricsOk({ ...measured, chain_verified_payments: null })).toBe(true);
    expect(metricsOk({ ...measured, signed_receipts: null })).toBe(true);
  });

  it("pins the exact key set: a missing key, an extra key or a rate is refused", () => {
    for (const k of KEYS) {
      const rest = Object.fromEntries(Object.entries(measured).filter(([x]) => x !== k));
      expect(metricsOk(rest), k).toBe(false);
    }
    for (const extra of ["verified_rate", "percentage", "total", "org_id", "reservations"])
      expect(metricsOk({ ...measured, [extra]: 1 }), extra).toBe(false);
    expect(metricsOk({ ...measured, outcomes_all_time: { ...outcomes, total: 8 } })).toBe(false);
    const three = { verified: 5, failed: 2, unknown: 1 };
    expect(metricsOk({ ...measured, outcomes_all_time: three })).toBe(false);
  });

  it("never mixes measured and unmeasured outcomes, and below the threshold all five are null", () => {
    expect(metricsOk({ ...measured, outcomes_30d: null })).toBe(false);
    expect(metricsOk({ ...measured, organizations_with_verified_action: null })).toBe(false);
    expect(metricsOk({ ...unmeasured, outcomes_30d: outcomes })).toBe(false);
    expect(metricsOk({ ...unmeasured, outcomes_all_time: outcomes })).toBe(false);
    for (const k of [
      "organizations_with_verified_action",
      "chain_verified_payments",
      "signed_receipts",
    ])
      expect(metricsOk({ ...unmeasured, [k]: 0 }), k).toBe(false);
    // a field split into nulls is not "null as one object"
    const halves = { verified: null, failed: null, unknown: null, not_checked: null };
    expect(metricsOk({ ...unmeasured, outcomes_30d: halves })).toBe(false);
  });

  it("counts are non-negative integers and `as_of` is the start of a UTC day", () => {
    for (const bad of [-1, 1.5, "3", null])
      expect(metricsOk({ ...measured, outcomes_all_time: { ...outcomes, verified: bad } })).toBe(
        false,
      );
    expect(metricsOk({ ...measured, signed_receipts: -1 })).toBe(false);
    for (const t of [
      "2027-03-01T05:00:00Z",
      "2027-03-01T00:00:00+01:00",
      "2027-03-01T00:00:00.000Z",
      "2027-03-01",
      "2027-13-01T00:00:00Z",
      "2027-02-31T00:00:00Z",
      "2027-04-31T00:00:00Z",
    ])
      expect(metricsOk({ ...measured, as_of: t }), t).toBe(false);
  });

  it("is a planned website read with no credential, cached, and a 503 when there is no snapshot", () => {
    const get = op("/public/metrics", "get");
    expect(get?.["operationId"]).toBe("getPublicMetrics");
    expect(get?.["x-levyrail-status"]).toBe("planned");
    expect(get?.["x-levyrail-audience"]).toBe("dashboard");
    expect(get?.["security"]).toEqual([]);
    expect(get?.["parameters"]).toBeUndefined();
    expect(Object.keys(loadDoc().paths["/public/metrics"] ?? {})).toEqual(["get"]);
    expect(Object.keys(get?.responses ?? {}).sort()).toEqual(["200", "429", "503", "default"]);
    expect(JSON.stringify(get?.responses["200"])).toContain(
      '"#/components/schemas/PublicMetricsResponse"',
    );
    expect(JSON.stringify(get?.responses["200"])).toContain("public, max-age=3600");
    expect(JSON.stringify(get?.responses["200"])).toContain("public, max-age=60");
    expect(get?.responses["503"]?.description).toContain("service_unavailable");
    const retry = (
      get?.responses["503"] as { headers?: Record<string, { required?: boolean }> } | undefined
    )?.headers?.["Retry-After"];
    expect(retry?.required).toBe(true);
  });
});

describe("POST /public/plan-reservations", () => {
  it("takes the closed body of ADR-022 §4", () => {
    expect(PlanReservationRequest.safeParse(reservation).error).toBeUndefined();
    for (const plan of ["plan_1", "plan_3"]) expect(reserveOk({ ...reservation, plan })).toBe(true);
    expect(reserveOk({ ...reservation, clients: 1000 })).toBe(true);
    // any string: the human check decides (spec §6.2)
    expect(reserveOk({ ...reservation, human_check: "" })).toBe(true);
  });

  it("refuses a missing field, a free-text field, an unknown plan or version, and consent not true", () => {
    for (const k of Object.keys(reservation)) {
      const rest = Object.fromEntries(Object.entries(reservation).filter(([x]) => x !== k));
      expect(reserveOk(rest), k).toBe(false);
    }
    for (const extra of ["note", "name", "company", "consented_at", "org_id", "ip"])
      expect(reserveOk({ ...reservation, [extra]: "x" }), extra).toBe(false);
    for (const plan of ["plan_4", "pro", "", "PLAN_1"])
      expect(reserveOk({ ...reservation, plan }), plan).toBe(false);
    for (const clients of [0, 1001, 2.5, "3", -1])
      expect(reserveOk({ ...reservation, clients }), String(clients)).toBe(false);
    for (const consent of [false, "true", 1, null])
      expect(reserveOk({ ...reservation, consent }), String(consent)).toBe(false);
    for (const v of ["plan-reservation-v9", "", "PLAN-RESERVATION-V0"])
      expect(reserveOk({ ...reservation, consent_text_version: v }), v).toBe(false);
    for (const email of ["no-at-sign", "a@b@c", "a b@c.d", ""])
      expect(reserveOk({ ...reservation, email }), email).toBe(false);
    expect(reserveOk({ ...reservation, human_check: 1 })).toBe(false);
  });

  it("takes the approved consent text, plan-reservation-v1 (ADR-022 §7)", () => {
    expect(CONSENT_TEXT_VERSIONS).toContain("plan-reservation-v1");
    expect(reserveOk({ ...reservation, consent_text_version: "plan-reservation-v1" })).toBe(true);
    expect(reserveOk({ ...reservation, consent_text_version: "plan-reservation-v2" })).toBe(false);
  });

  it("every consent text id has the format the database checks", () => {
    expect(CONSENT_TEXT_VERSIONS.length).toBeGreaterThan(0);
    for (const v of CONSENT_TEXT_VERSIONS)
      expect(CONSENT_TEXT_VERSION_FORMAT.test(v), v).toBe(true);
  });

  it("answers the same empty object for a new and a known address", () => {
    expect(PlanReservationAccepted.safeParse({}).success).toBe(true);
    expect(PlanReservationAccepted.safeParse({ created: true }).success).toBe(false);
    expect(PlanReservationAccepted.safeParse({ already_reserved: false }).success).toBe(false);
  });

  it("is a planned website write with no credential and the refusals of §6.6c", () => {
    const post = op("/public/plan-reservations", "post");
    expect(post?.["operationId"]).toBe("createPlanReservation");
    expect(post?.["x-levyrail-status"]).toBe("planned");
    expect(post?.["x-levyrail-audience"]).toBe("dashboard");
    expect(post?.["security"]).toEqual([]);
    expect(Object.keys(loadDoc().paths["/public/plan-reservations"] ?? {})).toEqual(["post"]);
    expect(Object.keys(post?.responses ?? {}).sort()).toEqual(
      ["202", "400", "429", "503", "default"].sort(),
    );
    expect(JSON.stringify(post?.["requestBody"])).toContain(
      '"#/components/schemas/PlanReservationRequest"',
    );
    const params = (post?.["parameters"] ?? []) as { name: string }[];
    expect(params.map((p) => p.name)).not.toContain("Idempotency-Key");
    expect(post?.responses["400"]?.description).toContain("turnstile_failed");
    expect(post?.responses["503"]?.description).toContain("service_unavailable");
    const retry = (
      post?.responses["503"] as { headers?: Record<string, { required?: boolean }> } | undefined
    )?.headers?.["Retry-After"];
    expect(retry?.required).toBe(true);
  });
});

describe("spec §6.6c", () => {
  const spec = loadSpec();
  const section = spec.slice(spec.indexOf("### 6.6c "), spec.indexOf("### 6.7 "));

  it("its examples match the contract and its table names exactly the response keys", () => {
    const [metrics, body] = [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m): unknown =>
      JSON.parse(m[1] ?? ""),
    );
    expect(PublicMetricsResponse.safeParse(metrics).error).toBeUndefined();
    expect(PlanReservationRequest.safeParse(body).error).toBeUndefined();
    const rows = specTable(
      spec,
      "### 6.6c Public numbers and plan reservations (ADR-022; `planned`)",
    );
    expect(rows.slice(1).map((r) => r[0]?.replace(/`/g, ""))).toEqual([...KEYS]);
  });

  it("says the refusals, the cache and the threshold, and keeps the index rows", () => {
    const flat = section.replace(/\s+/g, " ");
    for (const s of [
      "`503 service_unavailable`, with `Retry-After`",
      "`429 rate_limited`",
      "`400 validation_failed`",
      "`400 turnstile_failed`",
      "`202 {}`",
      "public, max-age=3600`",
      "public, max-age=60`",
      "**all five** counts are `null`",
      "no rate, no percentage",
      "at most 4 KiB",
      "there is no `403`",
      "`Cache-Control: no-store`",
    ])
      expect(flat, s).toContain(s);
    const index = specTable(spec, "## 2. Endpoint index");
    const row = (route: string) => index.find((r) => r[0]?.includes(route))?.slice(1, 4);
    expect(row("GET /public/metrics")).toEqual(["none", "–", "`planned`"]);
    expect(row("POST /public/plan-reservations")).toEqual(["none", "–", "`planned`"]);
  });
});
