// ADR-032 §3.2–§3.8, spec §4.20: the contract of verify only before its routes run (`planned`):
// the body, the record and its invariants, the closed verdict table, the seven problem codes, the
// usage line and the two OpenAPI operations.
import { describe, expect, it } from "vitest";
import * as api from "../../packages/contracts/src/api/index.js";
import { PROBLEMS, Problem, problem } from "../../packages/contracts/src/problem.js";
import { loadDoc } from "./doc.js";

type Obj = Record<string, unknown>;
const doc = loadDoc() as unknown as { paths: Record<string, Record<string, Obj>> };

const ID = "0190a7c2-2222-7000-8000-000000000001";
const OTHER = "0190a7c2-2222-7000-8000-000000000002";
const ACCOUNT = "0190a7c2-2222-7000-8000-0000000000aa";
const SINCE = "2026-12-23T09:00:00.000Z";

const body = (extra: Obj = {}): Obj => ({
  type: "notion.create_page",
  expected: { parent: { page_id: "01900000-0000-7000-8000-0000000000c1" }, title: "Launch notes" },
  object: { id: "3f1c0d6e9a2b4c7d8e5f1a2b3c4d5e6f" },
  since: SINCE,
  ...extra,
});
const okBody = (v: Obj) => api.CreateVerificationRequest.safeParse(v).success;

describe("the body of POST /v1/verifications (§3.2)", () => {
  it("takes the documented body and fills tier and wait with their defaults", () => {
    const r = api.CreateVerificationRequest.parse(body());
    expect(r.tier).toBe("lite");
    expect(r.wait).toBe("sync");
    expect(
      okBody(
        body({
          account: ACCOUNT,
          tier: "full",
          wait: "async",
          external: {
            source: "n8n",
            action_id: "run-42",
            trace_id: "0af7651916cd43dd8448eb211c80319c",
          },
        }),
      ),
    ).toBe(true);
  });

  it("needs type, expected and since; object is optional in the schema (the type decides, 422)", () => {
    for (const k of ["type", "expected", "since"]) {
      const b = Object.fromEntries(Object.entries(body()).filter(([name]) => name !== k));
      expect(okBody(b), k).toBe(false);
    }
    const b = body();
    delete b.object;
    expect(okBody(b)).toBe(true);
  });

  it("takes since only as UTC with three fraction digits", () => {
    expect(okBody(body({ since: "2026-12-23T09:00:00Z" }))).toBe(false);
    expect(okBody(body({ since: "2026-12-23T09:00:00.000+01:00" }))).toBe(false);
    expect(okBody(body({ since: "2026-12-23T09:00:00.0000Z" }))).toBe(false);
    expect(okBody(body({ since: "2026-02-30T09:00:00.000Z" }))).toBe(false);
    expect(okBody(body({ since: "2026-12-23T09:00:00.123Z" }))).toBe(true);
  });

  it("names no tenant: any other field is refused (rule 2)", () => {
    for (const k of ["org_id", "client_id", "agent_id", "user_id", "payload"])
      expect(okBody(body({ [k]: ID })), k).toBe(false);
  });

  it("closes external: a known source, bounded printable ids, nothing else", () => {
    expect(okBody(body({ external: { source: "zapier" } }))).toBe(false);
    expect(okBody(body({ external: { action_id: "a b" } }))).toBe(false);
    expect(okBody(body({ external: { action_id: "x".repeat(256) } }))).toBe(false);
    expect(okBody(body({ external: { trace_id: "0AF7651916CD43DD8448EB211C80319C" } }))).toBe(
      false,
    );
    expect(okBody(body({ external: { org_id: ID } }))).toBe(false);
    for (const s of api.VERIFICATION_SOURCES)
      expect(okBody(body({ external: { source: s } })), s).toBe(true);
  });

  it("refuses an expected that is not an object, and an object without id", () => {
    expect(okBody(body({ expected: [] }))).toBe(false);
    expect(okBody(body({ expected: "x" }))).toBe(false);
    expect(okBody(body({ object: {} }))).toBe(false);
    expect(okBody(body({ object: { id: "" } }))).toBe(false);
  });
});

const record = (extra: Obj = {}): Obj => ({
  verification_id: ID,
  state: "done",
  type: "notion.create_page",
  provider: "notion",
  account: ACCOUNT,
  object_id: "3f1c0d6e9a2b4c7d8e5f1a2b3c4d5e6f",
  since: SINCE,
  since_by: "caller",
  tier: "lite",
  verdict: "VERIFIED",
  code: null,
  failed: null,
  counts: { properties_checked: 1 },
  matched_by: "reported",
  duplicate_of: null,
  rechecks_of: null,
  external: null,
  cost: { state: "known", amount_micros: "0" },
  signature: "pending",
  created_at: "2026-12-23T09:00:02.000Z",
  decided_at: "2026-12-23T09:00:03.000Z",
  ...extra,
});
const okRecord = (v: Obj) => api.VerificationV1.safeParse(v).success;
const reading = {
  state: "reading",
  verdict: null,
  code: null,
  decided_at: null,
  signature: null,
  matched_by: null,
};

describe("the record (§3.3, §3.5, §3.6, §3.8)", () => {
  it("is a VERIFIED with no code, signed later, and a reading with nothing decided", () => {
    expect(okRecord(record())).toBe(true);
    expect(okRecord(record({ signature: { kid: "lr-2026-12", jws: "a.b.c" } }))).toBe(true);
    expect(okRecord(record(reading))).toBe(true);
  });

  it("refuses a verdict, a code, a signature or a match while reading", () => {
    for (const [k, v] of [
      ["verdict", "VERIFIED"],
      ["code", "title"],
      ["decided_at", "2026-12-23T09:00:03.000Z"],
      ["signature", "pending"],
      ["matched_by", "reported"],
    ] as const)
      expect(okRecord(record({ ...reading, [k]: v })), k).toBe(false);
  });

  it("refuses a done record without a verdict or a signature state", () => {
    expect(okRecord(record({ verdict: null }))).toBe(false);
    expect(okRecord(record({ signature: null }))).toBe(false);
    expect(okRecord(record({ decided_at: null }))).toBe(false);
  });

  it("gives VERIFIED no code, and every other verdict its code", () => {
    expect(okRecord(record({ code: "title" }))).toBe(false);
    expect(okRecord(record({ verdict: "NOT_FOUND", code: null }))).toBe(false);
    expect(okRecord(record({ verdict: "NOT_FOUND", code: "page_not_found" }))).toBe(true);
  });

  it("refuses failed on a VERIFIED, and sets duplicate_of on a VERIFIED only", () => {
    expect(okRecord(record({ verdict: "MISMATCH", code: "title", failed: "title" }))).toBe(true);
    expect(okRecord(record({ failed: "title" }))).toBe(false);
    expect(okRecord(record({ duplicate_of: OTHER }))).toBe(true);
    expect(
      okRecord(record({ verdict: "NOT_FOUND", code: "page_not_found", duplicate_of: OTHER })),
    ).toBe(false);
  });

  it("carries the hint exactly with same_second_as_token", () => {
    const same = { verdict: "UNVERIFIABLE", code: "same_second_as_token" };
    expect(okRecord(record({ ...same, hint: "send an earlier since" }))).toBe(true);
    expect(okRecord(record(same))).toBe(false);
    expect(okRecord(record({ hint: "send an earlier since" }))).toBe(false);
  });

  it("declares a zero cost, never missing and never another amount (rule 7)", () => {
    expect(okRecord(record({ cost: { state: "known", amount_micros: "1" } }))).toBe(false);
    expect(okRecord(record({ cost: { state: "estimated", amount_micros: "0" } }))).toBe(false);
    const b = record();
    delete b.cost;
    expect(okRecord(b)).toBe(false);
  });

  it("never echoes expected, and names no tenant", () => {
    expect(okRecord(record({ expected: {} }))).toBe(false);
    expect(okRecord(record({ org_id: ID }))).toBe(false);
    expect(okRecord(record({ since_by: "token" }))).toBe(false);
  });
});

describe("the record follows the closed table (§3.3, §3.5)", () => {
  it("gives each verdict a code of its own row", () => {
    expect(
      okRecord(record({ verdict: "MISMATCH", code: "page_not_found", failed: "page_not_found" })),
    ).toBe(false);
    expect(okRecord(record({ verdict: "NOT_FOUND", code: "title" }))).toBe(false);
    expect(okRecord(record({ verdict: "PENDING", code: "title" }))).toBe(false);
    expect(okRecord(record({ verdict: "PENDING", code: "provider_unavailable" }))).toBe(true);
    expect(okRecord(record({ verdict: "PENDING", code: "not_published" }))).toBe(true);
    expect(okRecord(record({ verdict: "UNVERIFIABLE", code: null }))).toBe(false);
  });

  it("sets failed equal to code on a MISMATCH, and on the age check, which every judge fails", () => {
    expect(okRecord(record({ verdict: "MISMATCH", code: "title", failed: null }))).toBe(false);
    expect(okRecord(record({ verdict: "MISMATCH", code: "title", failed: "status" }))).toBe(false);
    const old = { verdict: "UNVERIFIABLE", code: "object_older_than_token" };
    expect(okRecord(record({ ...old, failed: "object_older_than_token" }))).toBe(true);
    expect(okRecord(record({ ...old, failed: null }))).toBe(false);
    expect(
      okRecord(record({ verdict: "UNVERIFIABLE", code: "ambiguous", failed: "ambiguous" })),
    ).toBe(false);
  });

  it("names how a VERIFIED object was matched (rule 6)", () => {
    expect(okRecord(record({ matched_by: null }))).toBe(false);
    expect(okRecord(record({ matched_by: "search" }))).toBe(true);
  });

  it("refuses an all-zero trace id (W3C)", () => {
    expect(okBody(body({ external: { trace_id: "0".repeat(32) } }))).toBe(false);
  });
});

describe("the closed verdict table (§3.3)", () => {
  const v = (reads: api.VerificationReadOutcome[]) => api.verdictOf(reads);

  it("is VERIFIED only with at least one read, every one a pass (rule 6)", () => {
    expect(v([{ result: "pass" }])).toEqual({ verdict: "VERIFIED", code: null });
    expect(v([{ result: "pass" }, { result: "pass" }])).toEqual({
      verdict: "VERIFIED",
      code: null,
    });
    expect(v([])).toEqual({ verdict: "UNVERIFIABLE", code: "invalid_plan" });
  });

  it("maps each listed code to its verdict", () => {
    for (const code of api.MISMATCH_CODES)
      expect(v([{ result: "fail", code }]).verdict, code).toBe("MISMATCH");
    for (const code of api.NOT_FOUND_CODES)
      expect(v([{ result: "unknown", code }]).verdict, code).toBe("NOT_FOUND");
    for (const code of api.PENDING_CODES)
      expect(v([{ result: "unknown", code }]).verdict, code).toBe("PENDING");
    expect(v([{ port_error: "provider_unavailable" }]).verdict).toBe("PENDING");
  });

  it("is UNVERIFIABLE for the age check, the listed unknowns, other port errors and any code not listed", () => {
    expect(v([{ result: "fail", code: "object_older_than_token" }])).toEqual({
      verdict: "UNVERIFIABLE",
      code: "object_older_than_token",
    });
    for (const code of [
      "same_second_as_token",
      "ambiguous",
      "read_truncated",
      "list_truncated",
      "reported_missing",
      "malformed",
      "invalid_plan",
      "account_mismatch",
      "scope_missing",
      "no_unpublish_event",
      "payload_gone",
      "something_new",
    ])
      expect(v([{ result: "unknown", code }]).verdict, code).toBe("UNVERIFIABLE");
    for (const e of ["no_credential", "read_failed", "credential_can_write", "item_not_found"])
      expect(v([{ port_error: e }]).verdict, e).toBe("UNVERIFIABLE");
  });

  it("needs the result and the code together: a code in the wrong row is UNVERIFIABLE", () => {
    expect(v([{ result: "unknown", code: "title" }]).verdict).toBe("UNVERIFIABLE");
    expect(v([{ result: "fail", code: "page_not_found" }]).verdict).toBe("UNVERIFIABLE");
    expect(v([{ result: "fail", code: "pending" }]).verdict).toBe("UNVERIFIABLE");
  });

  it("is decided by the first read that is not a pass", () => {
    expect(
      v([
        { result: "pass" },
        { result: "fail", code: "title" },
        { result: "unknown", code: "page_not_found" },
      ]),
    ).toEqual({ verdict: "MISMATCH", code: "title" });
  });
});

describe("the problem codes (§3.2)", () => {
  const CODES = [
    "type_not_verifiable",
    "object_required",
    "object_mismatch",
    "object_not_accepted",
    "invalid_since",
    "account_mismatch",
    "sandbox_not_verifiable",
  ] as const;

  it("are 422 and not retryable, and make a valid problem", () => {
    for (const code of CODES) {
      expect(PROBLEMS[code], code).toMatchObject({ status: 422, retryable: false });
      expect(Problem.safeParse(problem(code)).success, code).toBe(true);
    }
  });

  it("leave sandbox_type_unsupported with its own meaning", () => {
    expect(PROBLEMS.sandbox_type_unsupported.status).toBe(422);
    expect(PROBLEMS.sandbox_not_verifiable.title).not.toBe(PROBLEMS.sandbox_type_unsupported.title);
  });
});

describe("GET /v1/usage (§3.8, spec §6.5)", () => {
  const usage = (extra: Obj = {}): Obj => ({
    plan: "free",
    day: "2026-12-23",
    actions: { limit: 100, used: 3, remaining: 97, resets_at: "2026-12-24T00:00:00.000Z" },
    ...extra,
  });
  const ok = (u: Obj) => api.UsageResponse.safeParse(u).success;

  it("still takes an answer without verifications (the route ships later)", () => {
    expect(ok(usage())).toBe(true);
  });

  it("takes the verifications line with the rules of the actions line", () => {
    const line = { limit: 20, used: 25, remaining: 0, resets_at: "2026-12-24T00:00:00.000Z" };
    expect(ok(usage({ verifications: line }))).toBe(true);
    expect(ok(usage({ verifications: { ...line, remaining: 1 } }))).toBe(false);
    expect(ok(usage({ verifications: { ...line, resets_at: "2026-12-25T00:00:00.000Z" } }))).toBe(
      false,
    );
  });
});

describe("the OpenAPI operations", () => {
  const post = doc.paths["/v1/verifications"]?.post;
  const get = doc.paths["/v1/verifications/{id}"]?.get;

  it("are implemented, with the documented ids", () => {
    expect(post?.operationId).toBe("createVerification");
    expect(post?.["x-levyrail-status"]).toBe("implemented");
    expect(get?.operationId).toBe("getVerification");
    expect(get?.["x-levyrail-status"]).toBe("implemented");
  });

  it("answer 201, 202 and 200 with the record, and the documented errors", () => {
    const responses = post?.responses as Obj;
    for (const s of ["201", "202", "200", "400", "403", "404", "409", "422", "429"])
      expect(Object.keys(responses), s).toContain(s);
    const text = JSON.stringify(responses["422"]);
    for (const code of [
      "type_not_verifiable",
      "object_required",
      "object_mismatch",
      "object_not_accepted",
      "invalid_since",
      "account_mismatch",
      "sandbox_not_verifiable",
      "invalid_payload",
    ])
      expect(text, code).toContain(code);
    expect(JSON.stringify(responses["400"])).toContain("idempotency_key_missing");
  });

  it("are secured by the scopes keys already hold (ADR-032 §3.2, amended: no new scope)", () => {
    const scopes = (op: Obj | undefined) =>
      ((op?.security ?? []) as Record<string, string[]>[]).flatMap((r) => Object.values(r).flat());
    expect(scopes(post)).toEqual(expect.arrayContaining(["actions:write", "approvals:decide"]));
    expect(scopes(post)).not.toContain("verifications:write");
    expect(scopes(get)).toEqual(["actions:read"]);
    // each scope its own alternative, never two in one requirement (no key holds both)
    for (const op of [post, get]) {
      const apiKeyReqs = ((op?.security ?? []) as Record<string, string[]>[]).filter(
        (r) => Object.values(r).flat().length > 0,
      );
      for (const r of apiKeyReqs) expect(Object.values(r).flat()).toHaveLength(1);
    }
  });

  it("are no dashboard route: the SDKs, MCP and n8n build on them", () => {
    expect(post?.["x-levyrail-audience"]).toBeUndefined();
    expect(get?.["x-levyrail-audience"]).toBeUndefined();
  });
});

describe("a full verification never ends PENDING (§3.3)", () => {
  const pending = { verdict: "PENDING", code: "not_published", matched_by: "reported" };
  it("accepts a lite PENDING and refuses a done full PENDING", () => {
    expect(okRecord(record(pending))).toBe(true);
    expect(okRecord(record({ ...pending, tier: "full" }))).toBe(false);
    expect(okRecord(record({ ...pending, tier: "full", verdict: "UNVERIFIABLE" }))).toBe(true);
  });

  it("ends a full PENDING as UNVERIFIABLE with the deciding code, and keeps a lite one", () => {
    const reads: api.VerificationReadOutcome[] = [
      { result: "pass" },
      { result: "unknown", code: "not_published" },
    ];
    expect(api.finalVerdictOf(reads, "full")).toEqual({
      verdict: "UNVERIFIABLE",
      code: "not_published",
    });
    expect(api.finalVerdictOf(reads, "lite")).toEqual({
      verdict: "PENDING",
      code: "not_published",
    });
    expect(api.finalVerdictOf([{ port_error: "provider_unavailable" }], "full")).toEqual({
      verdict: "UNVERIFIABLE",
      code: "provider_unavailable",
    });
    expect(api.finalVerdictOf([{ result: "pass" }], "full").verdict).toBe("VERIFIED");
  });
});
