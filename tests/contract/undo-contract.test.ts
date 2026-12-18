// ADR-020 §3.4–§3.6, spec §4.1b: the contract of `POST /v1/actions/{id}/undo` before the route runs
// (`planned`): its body, its answer, the three problem codes and `reason`, the action's three
// fields, the OpenAPI operation, and the mock that clients are tested against. The mock holds two
// agents and two people of its one org, and registers no reverse type yet (ADR-020 §3.2 adapters
// come one provider per PR), so every undo it is asked for is refused with the API's reason.
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as api from "../../packages/contracts/src/api/index.js";
import { PROBLEMS, Problem, problem } from "../../packages/contracts/src/problem.js";
import { loadDoc } from "./doc.js";
import { MockLevyrail, mockKey } from "./mock/server.js";

const doc = loadDoc();
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(doc, "openapi");
const escape = (s: string) => s.replaceAll("~", "~0").replaceAll("/", "~1");
type Obj = Record<string, unknown>;

const REASONS: readonly api.NotUndoableReason[] = [
  "execution_not_succeeded",
  "is_undo",
  "type_has_no_undo",
  "no_known_target",
  "agent_must_propose",
];
const ID = "0190a7c2-1111-7000-8000-000000000001";
const OTHER = "0190a7c2-1111-7000-8000-000000000002";

describe("the problem codes of an undo (ADR-020 §3.1, §3.4)", () => {
  it("not_undoable, undo_exists and target_busy are 409 and not retryable", () => {
    expect(PROBLEMS.not_undoable).toMatchObject({ status: 409, retryable: false });
    expect(PROBLEMS.undo_exists).toMatchObject({ status: 409, retryable: false });
    expect(PROBLEMS.target_busy).toMatchObject({ status: 409, retryable: false });
  });

  it("undo_only_type is no problem code of its own: it is an invalid_payload (ADR-020 §3.1)", () => {
    expect(Object.keys(PROBLEMS)).not.toContain("undo_only_type");
  });

  it("the reasons are the closed list of §3.4, in its order", () => {
    expect([...api.NOT_UNDOABLE_REASONS]).toEqual(REASONS);
  });

  it("a not_undoable carries one of the reasons, and no other value", () => {
    for (const reason of REASONS)
      expect(Problem.safeParse(problem("not_undoable", { reason })).success, reason).toBe(true);
    expect(Problem.safeParse({ ...problem("not_undoable"), reason: "other" }).success).toBe(false);
  });

  it("reason is a member of a not_undoable only", () => {
    for (const code of ["undo_exists", "invalid_payload", "kill_switch_active"] as const)
      expect(Problem.safeParse({ ...problem(code), reason: "is_undo" }).success, code).toBe(false);
  });
});

describe("the body and the answer (§4.1b)", () => {
  const body = (v: unknown) => api.UndoActionRequest.safeParse(v).success;

  it("takes no body, an empty one, or a summary of 1 to 500 characters on one line", () => {
    expect(body({})).toBe(true);
    expect(body({ summary: "Take the post down: wrong price" })).toBe(true);
    expect(body({ summary: "é".repeat(500) })).toBe(true);
    expect(body({ summary: "x".repeat(501) })).toBe(false);
    expect(body({ summary: "" })).toBe(false);
    expect(body({ summary: "two\nlines" })).toBe(false);
    expect(body({ summary: "a\ttab" })).toBe(false);
    expect(body({ summary: "a\u2028b" })).toBe(false);
    expect(body({ summary: "a\u2029b" })).toBe(false);
    expect(body({ summary: "a\rb" })).toBe(false);
  });

  it("refuses any other field: the target is never taken from the request (ADR-020 §3.1)", () => {
    expect(body({ summary: "x", post_id: "42" })).toBe(false);
    expect(body({ payload: {} })).toBe(false);
    expect(body({ undoes_action_id: ID })).toBe(false);
  });

  it("answers the propose shape with undoes", () => {
    const answer = {
      action_id: OTHER,
      type: "cms.unpublish_post",
      execution_mode: "managed",
      snapshot_schema: "levyrail.cms_unpublish.v1",
      snapshot_hash: "a".repeat(64),
      expires_at: "2026-12-19T10:00:00.000Z",
      policy: { version: 3, decision: "REQUIRE_APPROVAL" },
      undoes: ID,
    };
    expect(api.UndoActionResponse.safeParse(answer).success).toBe(true);
    const without: Obj = { ...answer };
    delete without.undoes;
    expect(api.UndoActionResponse.safeParse(without).success).toBe(false);
    expect(api.UndoActionResponse.safeParse({ ...answer, undoes: null }).success).toBe(false);
    // an undo is never allowed without a person (ADR-020 §2.4)
    const denied = { ...answer, policy: { version: 3, decision: "DENY" } };
    expect(api.UndoActionResponse.safeParse(denied).success).toBe(true);
    const allowed = { ...answer, policy: { version: 3, decision: "ALLOW" } };
    expect(api.UndoActionResponse.safeParse(allowed).success).toBe(false);
  });
});

describe("the action's undo fields (ADR-020 §3.6)", () => {
  const base = {
    action_id: ID,
    type: "slack.post_message",
    execution_mode: "delegated",
    sandbox: false,
    workflow_id: null,
    site_id: null,
    post_id: null,
    status: { authorization: "AUTHORIZED", execution: "SUCCEEDED", verification: "VERIFIED" },
    evidence_level: "verified",
    snapshot_hash: "b".repeat(64),
    expires_at: "2026-12-19T10:00:00.000Z",
    closed_at: "2026-12-18T10:00:00.000Z",
  };
  const ok = (extra: Obj) => api.ActionStatusV1.safeParse({ ...base, ...extra }).success;

  it("may leave them out until the reads fill them, or carry each as an id or null", () => {
    expect(ok({})).toBe(true);
    expect(ok({ undoes: null, undo: null, undone_by: null })).toBe(true);
    expect(ok({ undoes: null, undo: OTHER, undone_by: null })).toBe(true);
    expect(ok({ undoes: null, undo: OTHER, undone_by: OTHER })).toBe(true);
    expect(ok({ undoes: OTHER, undo: null, undone_by: null })).toBe(true);
    expect(ok({ undo: "not-a-uuid" })).toBe(false);
  });

  it("undone_by is the live undo's id, never another", () => {
    expect(ok({ undo: null, undone_by: OTHER })).toBe(false);
    expect(ok({ undo: OTHER, undone_by: ID })).toBe(false);
  });

  it("an undo has no undo of its own (ADR-020 §2.2 item 2)", () => {
    expect(ok({ undoes: OTHER, undo: ID })).toBe(false);
    expect(ok({ undoes: OTHER, undo: ID, undone_by: ID })).toBe(false);
  });
});

describe("the OpenAPI operation undoAction", () => {
  const paths = doc.paths as Record<string, Record<string, Obj>>;
  const op = paths["/v1/actions/{id}/undo"]?.post as Obj;

  it("is planned, takes either key or a session, and an Idempotency-Key", () => {
    expect(op.operationId).toBe("undoAction");
    expect(op["x-levyrail-status"]).toBe("planned");
    expect(op.security).toEqual([
      { apiKey: ["actions:write"] },
      { apiKey: ["approvals:decide"] },
      { sessionCookie: [] },
    ]);
    const params = op.parameters as Obj[];
    expect(params.find((p) => p.name === "Idempotency-Key")?.required).toBe(true);
  });

  it("names every refusal of §3.5", () => {
    const text = (s: string): string =>
      (op.responses as Record<string, { description?: string }>)[s]?.description ?? "";
    for (const code of [
      "not_undoable",
      "undo_exists",
      "target_busy",
      "idempotency_key_mismatch",
      "policy_changed",
    ])
      expect(text("409"), code).toContain(code);
    for (const code of ["insufficient_role", "session_required", "kill_switch_active"])
      expect(text("403"), code).toContain(code);
    expect(text("404")).toContain("not_found");
  });

  it("the Problem component has reason, with the closed list", () => {
    const problemDoc = (doc.components as { schemas: Record<string, Obj> }).schemas.Problem;
    const reason = (problemDoc?.properties as Record<string, Obj>).reason;
    expect(reason?.enum).toEqual(REASONS);
  });

  it("names sandbox_type_unsupported as its 422, and the summary as one line", () => {
    const responses = op.responses as Record<string, { description?: string }>;
    expect(responses["422"]?.description).toContain("sandbox_type_unsupported");
    const req = (doc.components as { schemas: Record<string, Obj> }).schemas.UndoActionRequest;
    const summary = (req?.properties as Record<string, { description?: string }>).summary;
    expect(summary?.description).toContain("one line");
    expect(summary?.description).not.toContain("except a line feed or a tab");
  });

  it("names undo_only_type on propose", () => {
    const propose = paths["/v1/actions"]?.post as Obj;
    const text = String((propose.responses as Record<string, Obj>)["422"]?.description);
    expect(text).toContain("undo_only_type");
  });
});

describe("the mock: POST /v1/actions/{id}/undo", () => {
  const A = mockKey("agent", 1);
  const B = mockKey("agent", 2);
  const P = mockKey("human", 1);
  const Q = mockKey("human", 2);
  let mock: MockLevyrail;
  let url: string;
  let keyNo = 0;
  const fresh = () => `undo-${String((keyNo += 1))}`;
  beforeAll(async () => {
    mock = new MockLevyrail({ decision: "ALLOW" });
    url = await mock.start();
  });
  afterAll(async () => {
    await mock.stop();
  });

  const post = async (key: string, path: string, idem: string, body?: unknown) => {
    const res = await fetch(`${url}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Idempotency-Key": `"${idem}"`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Obj };
  };
  /** An undo, its answer held to the document's schema for that status. */
  const undo = async (key: string, id: string, idem = fresh(), body?: unknown) => {
    const r = await post(key, `/v1/actions/${id}/undo`, idem, body);
    const listed = String(r.status);
    const responses = (doc.paths as Record<string, Record<string, Obj>>)["/v1/actions/{id}/undo"]
      ?.post?.responses as Record<string, unknown>;
    const at = listed in responses ? listed : "default";
    const validate = ajv.compile({
      $ref: `openapi#/paths/${escape("/v1/actions/{id}/undo")}/post/responses/${at}/content/${escape("application/problem+json")}/schema`,
    });
    expect(validate(r.body), JSON.stringify(validate.errors)).toBe(true);
    return r;
  };
  const proposal = (summary: string) => ({
    type: "http.request",
    payload: { method: "POST", url: "https://api.example.com/v1/orders", summary },
    estimate: { amount_micros: "1000", currency: "USD" },
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const proposeFor = async (key: string) => {
    const r = await post(key, "/v1/actions", fresh(), proposal(key.slice(8, 16)));
    expect(r.status).toBe(201);
    return r.body.action_id as string;
  };
  const execute = async (key: string, id: string) => {
    const t = await post(key, `/v1/actions/${id}/execution-token`, fresh(), {});
    expect(t.status).toBe(201);
    const body = {
      execution_token: t.body.execution_token,
      outcome: "succeeded",
      cost: { state: "unknown" },
    };
    expect((await post(key, `/v1/actions/${id}/result`, fresh(), body)).status).toBe(201);
  };

  it("an agent key's user: key is 400 on propose, on the undo and on the execution token (§3.6)", async () => {
    for (const key of [A, B]) {
      const id = await proposeFor(key);
      for (const path of [
        "/v1/actions",
        `/v1/actions/${id}/undo`,
        `/v1/actions/${id}/execution-token`,
      ]) {
        const r = await post(key, path, "user:x", path === "/v1/actions" ? proposal("u") : {});
        expect([r.status, r.body.code], path).toEqual([400, "validation_failed"]);
      }
    }
  });

  it("another agent's action, or no such action, is 404, never not_undoable", async () => {
    const a = await proposeFor(A);
    const b = await proposeFor(B);
    for (const [key, id] of [
      [B, a],
      [A, b],
      [A, ID],
    ] as const) {
      const r = await undo(key, id);
      expect([r.status, r.body.code]).toEqual([404, "not_found"]);
    }
  });

  it("an action not executed with SUCCEEDED is execution_not_succeeded, for each agent", async () => {
    for (const key of [A, B]) {
      const r = await undo(key, await proposeFor(key));
      expect([r.status, r.body.code, r.body.reason]).toEqual([
        409,
        "not_undoable",
        "execution_not_succeeded",
      ]);
    }
  });

  it("a succeeded action of a type with no reverse is type_has_no_undo", async () => {
    for (const key of [A, B]) {
      const id = await proposeFor(key);
      await execute(key, id);
      const r = await undo(key, id, fresh(), { summary: "wrong order" });
      expect([r.status, r.body.code, r.body.reason]).toEqual([
        409,
        "not_undoable",
        "type_has_no_undo",
      ]);
    }
  });

  it("a person asking to undo a delegated original gets agent_must_propose, for each person", async () => {
    const id = await proposeFor(A);
    await execute(A, id);
    for (const key of [P, Q]) {
      const r = await undo(key, id);
      expect([r.status, r.body.code, r.body.reason]).toEqual([
        409,
        "not_undoable",
        "agent_must_propose",
      ]);
    }
  });

  it("a person's 214-character key is 400 before the lookup, as any bad key", async () => {
    for (const key of [P, Q]) {
      const r = await undo(key, ID, "k".repeat(214));
      expect([r.status, r.body.code]).toEqual([400, "validation_failed"]);
    }
  });

  it("a person's key is 1 to 213 characters on this route (§1.6)", async () => {
    const id = await proposeFor(A);
    expect((await undo(P, id, "k".repeat(213))).status).toBe(409);
    const long = await undo(P, id, "k".repeat(214));
    expect([long.status, long.body.code]).toEqual([400, "validation_failed"]);
    // an agent's key keeps the 255 of every route
    expect((await undo(A, id, "k".repeat(255))).status).toBe(409);
  });

  it("refuses a body with another field, or a summary on two lines", async () => {
    const id = await proposeFor(A);
    for (const body of [{ post_id: "42" }, { summary: "a\nb" }, { summary: "" }]) {
      const r = await undo(A, id, fresh(), body);
      expect([r.status, r.body.code], JSON.stringify(body)).toEqual([400, "validation_failed"]);
    }
  });
});
