// LEV-014: what the independent review of the OpenAPI document (30/11, opus, fresh context) found,
// as tests. Each group fails on the document before the fix and passes after. The document is
// frozen on 7-8 Dec: after that none of this can change without /v2.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020 as Ajv } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  type Operation,
  loadDoc,
  loadSpec,
  operations,
  reachableSchemas,
  specTable,
} from "./doc.js";

type Obj = Record<string, unknown>;
const frozenPath = fileURLToPath(new URL("../../apps/api/openapi.v1.frozen.json", import.meta.url));
const doc = loadDoc();
const spec = loadSpec();
const ops = operations(doc, { legacy: false });
const schemas = doc.components.schemas as Record<string, Obj>;
const byId = (id: string): { method: string; path: string; op: Obj & Operation } => {
  const found = ops.find((o) => o.op.operationId === id);
  if (found === undefined) throw new Error(`no operation ${id}`);
  return found as never;
};
const props = (name: string): Record<string, Obj> => (schemas[name]?.properties ?? {}) as never;
const key = (o: { method: string; path: string }) => `${o.method} ${o.path}`;
const id = (o: { op: unknown }): string => String((o.op as Obj).operationId);

describe("the Problem component (blocking 1)", () => {
  const problem = schemas.Problem as Obj;

  it("names `code` as an open set: a plain string, because every code of §4.10 and §6.7 must pass", () => {
    const code = (problem.properties as Record<string, Obj>).code as Obj;
    expect(code.type).toBe("string");
    for (const k of ["enum", "const", "pattern"]) expect(code, k).not.toHaveProperty(k);
    expect(code["x-levyrail-open-set"]).toBe(true);
  });

  it("is open (a client ignores a member it does not know) and carries every member a problem has", () => {
    expect(problem.additionalProperties).not.toBe(false);
    for (const member of [
      "type",
      "title",
      "status",
      "code",
      "retryable",
      "detail",
      "remediation",
      "errors",
      "scope",
    ])
      expect(problem.properties, member).toHaveProperty(member);
    expect(problem.required).toEqual(["type", "title", "status", "code", "retryable"]);
    expect((problem.properties as Record<string, Obj>).type).not.toHaveProperty("format");
  });

  it("lists no tax-era code anywhere in the document", () => {
    const text = JSON.stringify(doc);
    for (const gone of [
      "quote_expired",
      "quote_not_found",
      "tax_quote_unavailable",
      "idempotency_key_reused",
      "unknown_asset",
    ])
      expect(text, gone).not.toContain(gone);
  });

  it("is the same open set in every schema an answer can reach, errors included", () => {
    const answers = reachableSchemas(
      doc,
      ops.map((o) => o.op.responses),
    );
    const strict: string[] = [];
    // the managed demo's request components are strict on purpose; they are internal
    const demo = /^(OpenWorkflowRequest|ProposeActionRequest|CancelActionRequest|DecisionRequest)/;
    const walk = (node: unknown, where: string): void => {
      if (Array.isArray(node)) {
        node.forEach((n) => {
          walk(n, where);
        });
        return;
      }
      if (typeof node !== "object" || node === null) return;
      if ((node as Obj).additionalProperties === false) strict.push(where);
      for (const v of Object.values(node)) walk(v, where);
    };
    for (const name of answers) if (!demo.test(name)) walk(schemas[name], name);
    expect(strict).toEqual([]);
  });
});

describe("no component refers to itself (a generator cannot type it)", () => {
  it("has no cycle between components", () => {
    for (const name of Object.keys(schemas))
      expect(reachableSchemas(doc, schemas[name]), name).not.toContain(name);
  });
});

describe("the open sets (spec §1.9): named by where they are, not by what the property is called", () => {
  /** `Component.path.to[].property` of every schema marked as an open set, and the schema. */
  const marked: { path: string; node: Obj }[] = [];
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((n) => {
        walk(n, path);
      });
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const o = node as Obj;
    if (o["x-levyrail-open-set"] === true) marked.push({ path, node: o });
    for (const [k, v] of Object.entries(o)) {
      if (k === "properties")
        for (const [p, s] of Object.entries(v as Obj)) walk(s, `${path}.${p}`);
      else walk(v, k === "items" ? `${path}[]` : path);
    }
  };
  for (const [name, s] of Object.entries(schemas)) walk(s, name);

  it("lose their enum, their const and their pattern: a value added later must still pass", () => {
    expect(marked.length).toBeGreaterThan(5);
    for (const { path, node } of marked)
      for (const k of ["enum", "const", "pattern"])
        expect(node, `${path} ${k}`).not.toHaveProperty(k);
  });

  it("are exactly these paths, and no other property is quietly opened", () => {
    expect([...new Set(marked.map((m) => m.path))].sort()).toEqual(
      [
        "ActionReceiptV1.events[].actor.kind",
        "ActionReceiptV1.policy.reason",
        "ActionReceiptV1.type",
        "ActionStatusV1.type",
        "CostLineV1.kind",
        "MoneyAmountV1.basis",
        "Problem.code",
        "ProposeGenericActionResponse.snapshot_schema",
        "ProposeGenericActionResponse.type",
        "PublicReceiptV1.type",
        "PublicReceiptV1.verification.checks[].check",
        "UsageResponse.plan",
        "ActionReceiptV1.verification.results[].check",
        "ReceiptKeysResponse.keys[].status",
        "ActionReceiptV1.unsigned_reason",
        "PublicReceiptV1.unsigned_reason",
        "ActionReceiptV1.verification.results[].evidence.reason",
        "WebhookEndpoint.event_types[]",
        "WebhookDelivery.type",
        "WebhookDelivery.error",
      ].sort(),
    );
  });

  it("keeps the kind of a key closed: agent or human", () => {
    const text = JSON.stringify(schemas.ApiKeyV1);
    expect(text).toContain('"const":"agent"');
    expect(text).toContain('"const":"human"');
    expect(text).not.toContain("x-levyrail-open-set");
  });

  it("makes the plan a plain string: a paid plan after the beta is a value, not a new contract", () => {
    const plan = props("UsageResponse").plan as Obj;
    expect(plan.type).toBe("string");
    for (const k of ["const", "enum"]) expect(plan, k).not.toHaveProperty(k);
  });
});

describe("who may call (blocking 3): the Kind column of §2 as security", () => {
  const index = specTable(spec, "## 2. Endpoint index").flatMap((cells) =>
    [...(cells[0] ?? "").matchAll(/`(GET|POST|PUT|PATCH|DELETE) (\/\S*?)`/g)].map((m) => ({
      op: `${m[1] ?? ""} ${m[2] ?? ""}`,
      kind: cells[1] ?? "",
    })),
  );

  it("marks every operation with its Kind, the same as the spec says", () => {
    expect(index.length).toBeGreaterThan(20);
    for (const row of index) {
      const found = ops.find((o) => key(o) === row.op);
      expect(found, row.op).toBeDefined();
      expect((found?.op as Obj)["x-levyrail-kind"], row.op).toBe(row.kind);
    }
  });

  it("secures it as a key, a session, both or neither", () => {
    for (const { method, path, op } of ops) {
      const kind = (op as Obj)["x-levyrail-kind"];
      const alts = ((op.security ?? []) as Record<string, unknown>[]).map((a) =>
        Object.keys(a).join("+"),
      );
      const expected: Record<string, string[]> = {
        agent: ["apiKey"],
        human: ["apiKey", "sessionCookie"],
        any: ["apiKey", "sessionCookie"],
        session: ["sessionCookie"],
        none: [],
      };
      const want = expected[String(kind)] ?? ["?"];
      expect(new Set(alts), `${method} ${path}`).toEqual(new Set(want));
    }
  });

  it("asks for the CSRF token of a cookie on every write, required only when a cookie is all there is", () => {
    for (const { method, path, op } of ops) {
      const security = (op.security ?? []) as Record<string, unknown>[];
      const cookie = security.some((a) => "sessionCookie" in a);
      const csrf = ((op.parameters ?? []) as Obj[]).find((p) => p.name === "X-CSRF-Token");
      const write = method !== "GET";
      // (`GET /v1/api-keys` and `GET /v1/clients` are the reads that ask for it: ADR-005 §2.9,
      // round 3 B2; ADR-005 §12 item 8; and `GET /v1/chat/slack/installation`, as it names a
      // workspace: spec §4.15, F2 §6)
      if (!(
        (cookie && write) ||
        path === "/v1/api-keys" ||
        path === "/v1/clients" ||
        path === "/v1/chat/slack/installation" ||
        path === "/v1/members" ||
        path === "/v1/report/export" ||
        (method === "GET" && path === "/v1/webhooks/endpoints")
      )) {
        expect(csrf, `${method} ${path} needs none`).toBeUndefined();
        continue;
      }
      expect(csrf, `${method} ${path}`).toBeDefined();
      expect(csrf?.in).toBe("header");
      expect(csrf?.required, `${method} ${path}`).toBe(security.every((a) => "sessionCookie" in a));
    }
  });
});

describe("the status codes of an operation (should-fix 4): it cannot change after the freeze", () => {
  // (`/health` is the liveness probe: it is not limited and answers nothing else)
  const limited = ops.filter((o) => o.path !== "/health");

  it("answers 429 on every v1 operation, with Retry-After", () => {
    for (const { method, path, op } of limited) {
      const r429 = (op.responses as Record<string, Obj>)["429"];
      expect(r429, `${method} ${path}`).toBeDefined();
      expect(r429?.headers, `${method} ${path}`).toHaveProperty("Retry-After");
    }
  });

  it("has a default answer that is a problem, for the status that is not listed (500, 503)", () => {
    for (const { method, path, op } of limited) {
      const d = (op.responses as Record<string, Obj>).default;
      expect(d, `${method} ${path}`).toBeDefined();
      expect(d?.content, `${method} ${path}`).toEqual({
        "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } },
      });
    }
  });

  it("lists every status the error tables of §3.4, §4.1, §4.2 and §4.3 list", () => {
    const sections: [string, string][] = [
      ["### 3.4 `POST /v1/approvals/{action_id}/decision` — approve or reject", "decideApproval"],
      ["### 4.1 `POST /v1/actions` — propose (generic)", "proposeAction"],
      [
        "### 4.2 `POST /v1/actions/{id}/execution-token` — permission to execute",
        "issueExecutionToken",
      ],
      ["### 4.3 `POST /v1/actions/{id}/result` — report what happened", "reportActionResult"],
    ];
    for (const [heading, id] of sections) {
      const statuses = specTable(spec, heading).flatMap((c) =>
        /^[0-9]{3}( \/ [0-9]{3})*$/.test(c[0] ?? "") ? (c[0] ?? "").split(" / ") : [],
      );
      expect(statuses.length, heading).toBeGreaterThan(0);
      const responses = Object.keys(byId(id).op.responses ?? {});
      for (const s of statuses) expect(responses, `${id} ${s}`).toContain(s);
    }
  });

  it("lists the status a text of the spec promises", () => {
    // §4.4: no budget in that currency is 404 not_found; `currency` is a query parameter, so 400
    const budget = byId("getBudget").op.responses as Record<string, unknown>;
    expect(budget).toHaveProperty("404");
    expect(budget).toHaveProperty("400");
    // §6.5: 429 quota_exceeded with Retry-After on propose
    const propose = byId("proposeAction").op.responses as Record<string, Obj>;
    expect(propose["429"]?.headers).toHaveProperty("Retry-After");
    expect(String(propose["429"]?.description)).toContain("quota_exceeded");
    // §4.1: the 403 of propose names every code of the table
    const forbidden = String(propose["403"]?.description);
    for (const code of [
      "forbidden_scope",
      "wrong_principal_kind",
      "execution_mode_not_allowed",
      "kill_switch_active",
      "account_locked",
    ])
      expect(forbidden, code).toContain(code);
    // §6.1: a route that takes a key or a cookie can be sent both, which is refused
    for (const id of ["getUsage", "getBudget", "decideApproval", "getSession"])
      expect(
        String(((byId(id).op.responses as Record<string, Obj>)["400"] ?? {}).description),
        id,
      ).toContain("ambiguous_credentials");
  });
});

describe("the Idempotency-Key header (should-fix 5): an RFC 9651 string", () => {
  const keyed = ops.filter((o) =>
    ((o.op.parameters ?? []) as Obj[]).some((p) => p.name === "Idempotency-Key"),
  );

  it("is on the routes that create, and nowhere else", () => {
    expect(keyed.map((o) => o.op.operationId).sort()).toEqual(
      [
        "issueExecutionToken",
        "openWorkflow",
        "proposeAction",
        "reportActionResult",
        // ADR-005 §12 item 9: adding a client is a replay after a retry, never a second org
        "createClient",
        // ADR-020 §3.5: an undo is an action
        "undoAction",
        // ADR-032 §3.2: a verification is created, so it takes a key
        "createVerification",
      ].sort(),
    );
  });

  it("has a pattern that takes a quoted string and refuses a bare value", () => {
    for (const o of keyed) {
      const param = ((o.op.parameters ?? []) as Obj[]).find(
        (p) => p.name === "Idempotency-Key",
      ) as Obj;
      const schema = param.schema as Obj;
      expect(param.required).toBe(true);
      const ajv = new Ajv({ strict: false });
      const valid = ajv.compile(schema);
      for (const good of [
        '"8e03978e-40d5-43e8-bc93-6894a57f9324"',
        '"a"',
        '"a\\"b"',
        '"a\\\\b"',
        '"with space"',
      ])
        expect(valid(good), `${o.op.operationId} ${good}`).toBe(true);
      for (const bad of [
        "8e03978e",
        '""',
        '"open',
        'close"',
        '"a"b"',
        '"tab\there"',
        '"é"',
        '"a\\nb"',
        "",
        ' "a"',
        '"a" ',
      ])
        expect(valid(bad), `${o.op.operationId} ${JSON.stringify(bad)}`).toBe(false);
      expect(valid(`"${"x".repeat(255)}"`)).toBe(true);
      expect(valid(`"${"\\\\".repeat(255)}"`)).toBe(true); // 255 characters, 510 written
    }
  });
});

describe("the headers of an answer that the spec names (note 11)", () => {
  const ok = (id: string) => (byId(id).op.responses as Record<string, Obj>)["200"] as Obj;

  it("sets the cookies on a sign-in and never caches a public receipt", () => {
    expect(ok("verifyMagicLink").headers).toHaveProperty("Set-Cookie");
    expect(ok("getPublicReceipt").headers).toHaveProperty("Cache-Control");
    expect(JSON.stringify(ok("getPublicReceipt").headers)).toContain("no-store");
  });
});

describe("an optional body (should-fix 6)", () => {
  it("is not `required`: the token route and the cancel route may be called with none", () => {
    for (const id of ["issueExecutionToken", "cancelAction"])
      expect((byId(id).op.requestBody as Obj).required, id).toBe(false);
    for (const id of [
      "proposeAction",
      "reportActionResult",
      "decideApproval",
      "resolveUnknownAction",
      "setKillSwitch",
    ])
      expect((byId(id).op.requestBody as Obj).required, id).toBe(true);
  });
});

describe("the usage object of a result report (should-fix 8)", () => {
  it("refuses a member that names a tenant or a user, in the document as the server does", () => {
    const names: Obj[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (typeof node !== "object" || node === null) return;
      if ("propertyNames" in node) names.push((node as Obj).propertyNames as Obj);
      for (const v of Object.values(node)) walk(v);
    };
    walk(schemas.ReportResultRequest);
    expect(names.length).toBeGreaterThan(0);
    const ajv = new Ajv({ strict: false });
    for (const propertyNames of names) {
      const check = ajv.compile({ type: "object", propertyNames });
      expect(check({ prompt_tokens: 1, output_tokens: 2 })).toBe(true);
      for (const bad of ["org_id", "client_id", "agent_id", "user_id", "tenant", "tenant_id"])
        expect(check({ [bad]: 1 }), bad).toBe(false);
    }
  });
});

describe("what a generator makes of it (should-fix 9)", () => {
  it("names the item of a list instead of copying it", () => {
    const items = (name: string) => (props(name).data ?? {}).items ?? {};
    expect(items("ListActionsResponse")).toEqual({ $ref: "#/components/schemas/ActionStatusV1" });
    expect(items("ListApiKeysResponse")).toEqual({ $ref: "#/components/schemas/ApiKeyV1" });
  });

  it("has the policy document as a component of its own, strict to send and open to read (spec §4.5)", () => {
    expect(schemas).toHaveProperty("PolicyDocument");
    expect(schemas.PolicyDocument?.additionalProperties).toBe(false);
    expect(props("PublishPolicyRequest").document).toEqual({
      $ref: "#/components/schemas/PolicyDocument",
    });
    // (a version, or "no version": the union's second variant has the document)
    const version = (schemas.PolicyVersion?.anyOf as Obj[]).find(
      (v) => "document" in (v.properties as Obj),
    );
    expect((version?.properties as Obj).document).toEqual({
      $ref: "#/components/schemas/PolicyDocumentRead",
    });
    expect(schemas.PolicyDocumentRead?.additionalProperties).not.toBe(false);
  });

  it("has the cost of a receipt as named components, and the receipt itself", () => {
    expect(schemas).toHaveProperty("ActionReceiptV1");
    for (const name of ["CostV1", "CostLineV1", "CostTotalV1", "MoneyAmountV1"])
      expect(schemas, name).toHaveProperty(name);
    expect(props("ActionReceiptV1").cost).toEqual({ $ref: "#/components/schemas/CostV1" });
  });

  it("takes `limit` as an integer from 1 to 100 that defaults to 25", () => {
    const limit = ((byId("listActions").op.parameters ?? []) as Obj[]).find(
      (p) => p.name === "limit",
    ) as Obj;
    expect(limit.schema).toEqual({ type: "integer", minimum: 1, maximum: 100, default: 25 });
  });
});

describe("the public projection (should-fix 10): internal variants can be removed", () => {
  const internal = Object.entries(schemas)
    .filter(([, s]) => s["x-levyrail-status"] === "internal")
    .map(([n]) => n)
    .sort();

  it("marks the managed demo's components internal, and only those", () => {
    expect(internal).toEqual([
      "OpenWorkflowRequest",
      "OpenWorkflowResponse",
      "ProposeActionRequest",
      "ProposeActionResponse",
    ]);
  });

  it("leaves no dangling reference once internal operations, components and variants are dropped", () => {
    const drop = new Set(internal.map((n) => `#/components/schemas/${n}`));
    const strip = (node: unknown): unknown => {
      if (Array.isArray(node))
        return node
          .filter(
            (n) => !(typeof n === "object" && n !== null && drop.has(String((n as Obj).$ref))),
          )
          .map(strip);
      if (typeof node !== "object" || node === null) return node;
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, strip(v)]));
    };
    const paths: Record<string, Obj> = {};
    for (const [p, item] of Object.entries(doc.paths)) {
      const kept = Object.entries(item).filter(
        ([, op]) => (op as unknown as Obj)["x-levyrail-status"] !== "internal",
      );
      if (kept.length > 0) paths[p] = Object.fromEntries(kept);
    }
    const publicDoc = strip({
      paths,
      components: {
        schemas: Object.fromEntries(Object.entries(schemas).filter(([n]) => !internal.includes(n))),
      },
    }) as { paths: Obj; components: { schemas: Obj } };
    const refs = JSON.stringify(publicDoc).match(/#\/components\/schemas\/[A-Za-z0-9_]+/g) ?? [];
    for (const ref of refs)
      expect(publicDoc.components.schemas, ref).toHaveProperty(ref.split("/").pop() ?? "");
    // the delegated propose is still there, with one variant
    const propose = (publicDoc.paths["/v1/actions"] as Obj).post as Obj;
    expect(JSON.stringify(propose)).toContain("ProposeGenericActionRequest");
    expect(JSON.stringify(propose)).not.toContain('ProposeActionRequest"');
  });
});

describe("the checks of a verification are open in fact, not only in name (second review, finding 1)", () => {
  const ajv = new Ajv({ strict: false });
  const items = (): unknown => ({
    $ref: "#/components/schemas/ActionReceiptV1/properties/verification/properties/results/items",
    components: doc.components,
  });
  const result = (check: string, evidence: unknown) => ({
    result_id: "8e03978e-40d5-43e8-bc93-6894a57f9324",
    check,
    result: "unknown",
    checked_at: "2026-12-01T10:00:00Z",
    evidence,
  });

  it("accepts a result of a check the document does not name yet", () => {
    const valid = ajv.compile(items() as never);
    expect(valid(result("dns_record", { resolved: ["192.0.2.1"] }))).toBe(true);
  });

  it("still holds a known check to its evidence, and never accepts a result with no evidence", () => {
    const valid = ajv.compile(items() as never);
    expect(valid(result("dns_record", "not an object"))).toBe(false);
    expect(valid({ ...result("dns_record", {}), result: "maybe" })).toBe(false);
    const noEvidence: Record<string, unknown> = result("dns_record", {});
    delete noEvidence.evidence;
    expect(valid(noEvidence)).toBe(false);
  });

  it("marks the variant that takes any check as the fallback the freeze rule reads", () => {
    const verification = props("ActionReceiptV1").verification as Obj;
    const list = (verification.properties as Record<string, Obj>).results?.items as Obj;
    const variants = list.anyOf as Obj[];
    expect(list.oneOf).toBeUndefined();
    expect(variants.filter((v) => v["x-levyrail-fallback"] === true)).toHaveLength(1);
    expect(variants.at(-1)?.["x-levyrail-fallback"]).toBe(true);
  });
});

describe("what a 403 and a 503 say, per operation (second review, findings 7 and 8)", () => {
  it("names kill_switch_active on the operations a kill switch stops, and only on those (§4.6)", () => {
    const stopped = new Set(["proposeAction", "issueExecutionToken", "undoAction"]);
    for (const o of ops) {
      const id = String(o.op.operationId);
      const forbidden = (o.op.responses as Record<string, Obj>)["403"];
      if (forbidden === undefined) continue;
      expect(String(forbidden.description).includes("kill_switch_active"), id).toBe(
        stopped.has(id),
      );
    }
  });

  it("names csrf_failed only where a cookie can write, and account_locked wherever a credential is taken", () => {
    for (const o of ops) {
      const id = String(o.op.operationId);
      const forbidden = (o.op.responses as Record<string, Obj>)["403"];
      if (forbidden === undefined) continue;
      const writes = o.method.toLowerCase() !== "get";
      const takesCookie = !["agent", "none"].includes(String((o.op as Obj)["x-levyrail-kind"]));
      // (the reads that ask for the token: ADR-005 §2.9, `GET /v1/api-keys`; ADR-005 §12 item 8,
      // `GET /v1/clients`; spec §4.15, F2 §6, `GET /v1/chat/slack/installation`)
      const reads =
        id === "listApiKeys" ||
        id === "listClients" ||
        id === "getSlackInstallation" ||
        id === "listMembers" ||
        id === "exportMonthlyReport" ||
        id === "listWebhookEndpoints";
      expect(String(forbidden.description).includes("csrf_failed"), id).toBe(
        (writes && takesCookie) || reads,
      );
      expect(String(forbidden.description), id).toContain("account_locked");
    }
  });

  it("says that the magic link can be unavailable, with the time to wait (ADR-005 §3, spec §6.2)", () => {
    const answer = (byId("requestMagicLink").op.responses as Record<string, Obj>)["503"];
    expect(String(answer?.description)).toContain("service_unavailable");
    expect(answer?.headers).toHaveProperty("Retry-After");
    expect(spec).toMatch(/`503 service_unavailable`/);
  });
});

describe("the errors each operation names, one by one (second review, findings 10, 11 and 15)", () => {
  const answer = (id: string, status: string): Obj =>
    (byId(id).op.responses as Record<string, Obj>)[status] ?? {};
  const NAMED: readonly (readonly [string, string, readonly string[]])[] = [
    ["cancelAction", "409", ["too_late"]],
    ["decideApproval", "409", ["snapshot_mismatch", "not_pending", "action_expired"]],
    ["resolveUnknownAction", "409", ["not_unknown"]],
    ["publishPolicy", "422", ["invalid_policy"]],
    ["createApiKey", "409", ["key_limit_reached"]],
    ["setActionPublication", "409", ["not_publishable"]],
    ["verifyMagicLink", "400", ["invalid_token"]],
    ["verifyMagicLink", "403", ["account_locked"]],
    ["requestMagicLink", "400", ["turnstile_failed"]],
    ["issueExecutionToken", "409", ["token_already_issued", "action_not_executable"]],
    ["reportActionResult", "409", ["result_already_reported"]],
    ["getBudget", "404", ["not_found"]],
  ];

  for (const [id, status, codes] of NAMED)
    it(`${id} answers ${status} and names ${codes.join(", ")}, and each is a code of the spec`, () => {
      const text = String(answer(id, status).description);
      for (const code of codes) {
        expect(text, code).toContain(code);
        expect(spec, code).toContain(`\`${code}\``);
      }
    });

  it("says every 429 and 503 comes with Retry-After, which is always there", () => {
    for (const o of ops)
      for (const status of ["429", "503"]) {
        const r = (o.op.responses as Record<string, Obj>)[status];
        if (r === undefined) continue;
        const header = (r.headers as Record<string, Obj> | undefined)?.["Retry-After"];
        // (`kill_switch_busy` names Retry-After when the route knows it: no promise before there is code)
        expect(header?.required, `${key(o)} ${status}`).toBe(
          id(o) !== "setKillSwitch" || status !== "503",
        );
      }
  });

  it("names the scheme a 401 asks for (spec §1.2), on the operations a key can call", () => {
    for (const o of ops) {
      const kind = String((o.op as Obj)["x-levyrail-kind"]);
      const unauthorized = (o.op.responses as Record<string, Obj>)["401"];
      if (unauthorized === undefined) continue;
      const has = (unauthorized.headers as Record<string, unknown> | undefined)?.[
        "WWW-Authenticate"
      ];
      expect(has !== undefined, key(o)).toBe(["agent", "human", "any"].includes(kind));
    }
  });

  it("limits an Idempotency-Key to 255 characters in the pattern itself, escapes counted once", () => {
    const param = ((byId("proposeAction").op.parameters ?? []) as Obj[]).find(
      (p) => p.name === "Idempotency-Key",
    ) as Obj;
    const valid = new Ajv({ strict: false }).compile(param.schema as never);
    expect(valid(`"${"a".repeat(255)}"`)).toBe(true);
    expect(valid(`"${"a".repeat(256)}"`)).toBe(false);
    expect(valid(`"${'\\"'.repeat(255)}"`)).toBe(true);
    expect(valid(`"${'\\"'.repeat(256)}"`)).toBe(false);
    expect(valid('""')).toBe(false);
  });
});

describe("the length limits a request meets are in the document, as text (second review, finding 5)", () => {
  // A `maxLength` cannot be added after the freeze, and it cannot be exact: the server counts code
  // points after NFC and LF (spec §1.5), a JSON Schema counts them before. The limit is a sentence.
  const LIMITS: readonly (readonly [string, string, string])[] = [
    ["ProposeActionRequest", "title", "500"],
    ["ProposeActionRequest", "content", "200000"],
    ["ResolveUnknownRequest", "note", "1000"],
    ["SetKillSwitchRequest", "reason", "500"],
    ["MagicLinkRequest", "email", "254"],
  ];
  for (const [component, field, limit] of LIMITS)
    it(`${component}.${field} says ${limit}`, () => {
      const prop = props(component)[field] as Obj;
      expect(String(prop.description)).toContain(limit);
      expect(
        prop,
        "no maxLength: it would be wrong for a string that normalises shorter",
      ).not.toHaveProperty("maxLength");
    });
});

describe("a kill switch of a key that is not the org's is a 404, as §1.4 says of every id (finding 6)", () => {
  it("lists the 404 on setKillSwitch, and the spec says it", () => {
    const answer = (byId("setKillSwitch").op.responses as Record<string, Obj>)["404"];
    expect(String(answer?.description)).toContain("api_key_id");
    expect(spec).toMatch(/`api_key_id` that is unknown[\s\S]{0,160}`404 not_found`/);
  });
});

describe("the patterns an id has are in the document before the freeze (second review, note 12)", () => {
  it("gives receipt_id the form rcpt_<uuid>", () => {
    const prop = props("ActionReceiptV1").receipt_id as Obj;
    const re = new RegExp(String(prop.pattern));
    expect(re.test("rcpt_8e03978e-40d5-43e8-bc93-6894a57f9324")).toBe(true);
    expect(re.test("rcpt_x")).toBe(false);
    // Zod and the document say the same: a lower-case id (Postgres writes it so), nothing else
    expect(re.test("rcpt_8E03978E-40D5-43E8-BC93-6894A57F9324")).toBe(false);
    expect(re.test("8e03978e-40d5-43e8-bc93-6894a57f9324")).toBe(false);
  });

  it("gives the post_id of a status the pattern the receipt gives its own", () => {
    const status = (props("ActionStatusV1").post_id as { anyOf: Obj[] }).anyOf.find(
      (v) => v.type === "string",
    ) as Obj;
    const receipt = ((schemas.ActionReceiptV1 as Obj).properties as Record<string, Obj>)
      .target as Obj;
    const cms = JSON.stringify(receipt);
    expect(status.pattern).toBeDefined();
    expect(cms.toLowerCase()).toContain(JSON.stringify(status.pattern).slice(1, -1).toLowerCase());
  });
});

describe("the generator's guard against a schema with its own definitions (second review, finding 10)", () => {
  it("leaves no `$defs` and no `#/$defs` reference: every schema is a component", () => {
    const text = JSON.stringify(doc);
    expect(text).not.toContain("$defs");
  });
});

describe("round 2 of the review of the document", () => {
  const ajv = new Ajv({ strict: false });
  const itemsSchema = {
    $ref: "#/components/schemas/ActionReceiptV1/properties/verification/properties/results/items",
    components: doc.components,
  };
  const result = (check: string, evidence: unknown) => ({
    result_id: "8e03978e-40d5-43e8-bc93-6894a57f9324",
    check,
    result: "unknown",
    checked_at: "2026-12-01T10:00:00Z",
    evidence,
  });

  it("holds a check the document knows to its typed evidence: the fallback does not take it", () => {
    const valid = ajv.compile(itemsSchema as never);
    for (const known of ["rest_readback", "public_url", "http_check"])
      expect(valid(result(known, { anything: 1 })), known).toBe(false);
    expect(valid(result("dns_record", { anything: 1 }))).toBe(true);
  });

  it("answers with anyOf, not oneOf, wherever a response is a union of open variants", () => {
    for (const o of ops)
      for (const [status, r] of Object.entries((o.op.responses ?? {}) as Record<string, Obj>)) {
        const media = ((r.content ?? {}) as Record<string, Obj>)["application/json"];
        const schema = (media?.schema ?? {}) as Obj;
        expect(schema.oneOf, `${key(o)} ${status}`).toBeUndefined();
      }
  });

  // Gate of the freeze (issue #351): the two implemented reads still answer the managed demo's
  // strict schemas. Until C1 and C5 flip them the list below is exactly those two; once it is
  // empty the second test is the gate the tag needs.
  const strictReached = (): string[] =>
    ops
      .filter((o) => (o.op as Obj)["x-levyrail-status"] === "implemented")
      .filter((o) => {
        const ok = Object.entries((o.op.responses ?? {}) as Record<string, Obj>).filter(([s]) =>
          s.startsWith("2"),
        );
        const reached = reachableSchemas(
          doc,
          ok.map(([, r]) => r.content),
        );
        return [...reached].some((n) => {
          const walk = (node: unknown): boolean =>
            Array.isArray(node)
              ? node.some(walk)
              : typeof node === "object" && node !== null
                ? (node as Obj).additionalProperties === false || Object.values(node).some(walk)
                : false;
          return walk(schemas[n]);
        });
      })
      .map((o) => String(o.op.operationId))
      .sort();

  // "and no more": a third read becoming strict is a new finding. The two of #351 may leave the
  // list (the flip); the exact empty list is the gate below.
  it("knows which implemented reads still answer a strict schema (#351), and no more", () => {
    expect(["getAction", "getActionReceipt"]).toEqual(expect.arrayContaining(strictReached()));
  });

  it.skipIf(!existsSync(frozenPath))(
    "has no strict schema in an implemented answer when the freeze is cut",
    () => {
      expect(strictReached()).toEqual([]);
    },
  );
});

describe("round 3: the review of C1 on #448", () => {
  const answer = (opId: string, status: string): Obj =>
    (byId(opId).op.responses as Record<string, Obj>)[status] ?? {};

  it("B1: a kill switch that is busy is a 503 kill_switch_busy, with an optional Retry-After", () => {
    const busy = answer("setKillSwitch", "503");
    expect(String(busy.description)).toContain("kill_switch_busy");
    const header = (busy.headers as Record<string, Obj>)["Retry-After"] as Obj;
    expect(header.required).not.toBe(true);
    expect(spec).toContain("`kill_switch_busy`");
  });

  it("B2: listing the keys asks for the CSRF token, as the server does (ADR-005 §2.9)", () => {
    const param = ((byId("listApiKeys").op.parameters ?? []) as Obj[]).find(
      (p) => p.name === "X-CSRF-Token",
    );
    expect(param?.required).toBe(true);
    expect(String(answer("listApiKeys", "403").description)).toContain("csrf_failed");
    // and getSession, which the server does not ask it of, does not
    expect(
      ((byId("getSession").op.parameters ?? []) as Obj[]).some((p) => p.name === "X-CSRF-Token"),
    ).toBe(false);
  });

  it("#457: a proposal can answer 409 policy_changed, and the spec has the code", () => {
    expect(String(answer("proposeAction", "409").description)).toContain("policy_changed");
    expect(spec).toMatch(/\| `policy_changed`\s*\| 409/);
  });

  it("N1: no scope that the document does not list is promised in the spec", () => {
    expect(spec).not.toContain("usage\nscope belongs to LEV-008");
    expect(spec).not.toMatch(/usage\s+scope belongs to LEV-008/);
  });

  it("N2: the kill-switch request says that a key scope needs an api_key_id", () => {
    expect(String(props("SetKillSwitchRequest").api_key_id?.description)).toContain("api_key");
  });

  it("S2: the gate names the two operations and the schema they must answer", () => {
    // red until C1 and C5 flip them (#351); skipped until the freeze file exists
    const target = (opId: string): unknown =>
      ((byId(opId).op.responses as Record<string, Obj>)["200"]?.content as Record<string, Obj>)[
        "application/json"
      ]?.schema;
    if (!existsSync(frozenPath)) return;
    expect(target("getAction")).toEqual({ $ref: "#/components/schemas/ActionStatusV1" });
    expect(target("getActionReceipt")).toEqual({ $ref: "#/components/schemas/ActionReceiptV1" });
  });
});
