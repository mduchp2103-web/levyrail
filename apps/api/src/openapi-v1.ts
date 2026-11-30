// OpenAPI operations of the public v1 contract that are not live yet, and the components their
// schemas come from (docs/api-spec-v1.md §2, §4, §6). Every operation carries `x-levyrail-status`
// (`implemented`, `planned` or `internal`, spec §0), so a client generator, a reader and a test can
// tell what runs from what is promised.
//
// Request bodies are strict (`additionalProperties: false`) and name no principal; response
// objects are open, so a client ignores a field it does not know (spec §1.5, §1.9); the five open
// sets (`code`, `kind`, `basis`, `check`, `type`) are plain strings in an answer (spec §1.9).
import * as api from "@levyrail/contracts/api";
import { z } from "zod";

type Json = Record<string, unknown>;

/** The JSON Schema of a Zod schema, as a component. */
const toJson = (s: z.ZodType): Json => {
  const out = z.toJSONSchema(s, { target: "draft-2020-12", unrepresentable: "any" }) as Json;
  delete out.$schema;
  return out;
};

const OPEN_SET_PROPERTIES = new Set(["code", "kind", "basis", "check", "type"]);

/** A response schema: unknown fields allowed, open sets plain (spec §1.9). */
const open = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(open);
  if (typeof node !== "object" || node === null) return node;
  const out: Json = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "additionalProperties" && v === false) continue;
    if (k === "properties" && typeof v === "object" && v !== null) {
      out[k] = Object.fromEntries(
        Object.entries(v as Json).map(([name, prop]) => [
          name,
          OPEN_SET_PROPERTIES.has(name) && typeof prop === "object" && prop !== null
            ? open(withoutPattern(prop))
            : open(prop),
        ]),
      );
    } else out[k] = open(v);
  }
  return out;
};
const withoutPattern = (prop: object): object => {
  const rest: Json = { ...(prop as Json) };
  delete rest.pattern;
  delete rest.enum;
  return { ...rest, "x-levyrail-open-set": true };
};

/** Request components: exactly what a client may send. Response components: what it may rely on. */
const REQUESTS = {
  ProposeGenericActionRequest: api.ProposeGenericActionRequest,
  ExecutionTokenRequest: api.ExecutionTokenRequest,
  ReportResultRequest: api.ReportResultRequest,
  ResolveUnknownRequest: api.ResolveUnknownRequest,
  PublishPolicyRequest: api.PublishPolicyRequest,
  SetKillSwitchRequest: api.SetKillSwitchRequest,
  MagicLinkRequest: api.MagicLinkRequest,
  VerifyRequest: api.VerifyRequest,
  CreateApiKeyRequest: api.CreateApiKeyRequest,
  PublicationRequest: api.PublicationRequest,
} as const;
const RESPONSES = {
  ProposeGenericActionResponse: api.ProposeGenericActionResponse,
  ExecutionTokenResponse: api.ExecutionTokenResponse,
  ReportResultResponse: api.ReportResultResponse,
  ResolveUnknownResponse: api.ResolveUnknownResponse,
  BudgetStatus: api.BudgetStatus,
  PolicyVersion: api.PolicyVersion,
  PublishPolicyResponse: api.PublishPolicyResponse,
  KillSwitchRecord: api.KillSwitchRecord,
  KillSwitchStatus: api.KillSwitchStatus,
  ActionStatusV1: api.ActionStatusV1,
  ListActionsResponse: api.ListActionsResponse,
  MagicLinkResponse: api.MagicLinkResponse,
  VerifyResponse: api.VerifyResponse,
  SessionResponse: api.SessionResponse,
  ApiKeyV1: api.ApiKeyV1,
  ListApiKeysResponse: api.ListApiKeysResponse,
  CreateApiKeyResponse: api.CreateApiKeyResponse,
  UsageResponse: api.UsageResponse,
  PublicationResponse: api.PublicationResponse,
  PublicReceiptV1: api.PublicReceiptV1,
} as const;
/** Query objects: each property becomes a query parameter. */
const QUERIES = { ListActionsQuery: api.ListActionsQuery, ListApiKeysQuery: api.ListApiKeysQuery };

export const v1Schemas = (): Record<string, unknown> => ({
  ...Object.fromEntries(Object.entries(REQUESTS).map(([n, s]) => [n, toJson(s)])),
  ...Object.fromEntries(Object.entries(RESPONSES).map(([n, s]) => [n, open(toJson(s))])),
});

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (name: string) => ({ "application/json": { schema: ref(name) } });
const problem = (description: string, headers?: Json) => ({
  description,
  content: { "application/problem+json": { schema: ref("Problem") } },
  ...(headers === undefined ? {} : { headers }),
});

const RETRY_HEADERS = {
  "Retry-After": {
    description: "Seconds to wait; never retry sooner (spec §1.8, §6.5).",
    schema: { type: "integer", minimum: 1 },
  },
  "RateLimit-Limit": { schema: { type: "integer" } },
  "RateLimit-Remaining": { schema: { type: "integer" } },
  "RateLimit-Reset": { schema: { type: "integer", minimum: 1 } },
};

const idempotencyKey = {
  name: "Idempotency-Key",
  in: "header",
  required: true,
  description:
    "RFC 9651 string. Same key and same input → the original answer; other input → 409 idempotency_key_mismatch.",
  schema: { type: "string" },
};
const csrfToken = {
  name: "X-CSRF-Token",
  in: "header",
  required: true,
  description: "The `csrf_token` of sign-in; missing or wrong is 403 csrf_failed.",
  schema: { type: "string" },
};
const pathParam = (name: string, schema: Json = { type: "string", format: "uuid" }) => ({
  name,
  in: "path",
  required: true,
  schema,
});

/** Who may call: an agent key, a human key, either key or a session, a session only, no one. */
type Credential = "agent" | "human" | "any" | "session" | "none";

interface Def {
  readonly method: "get" | "post" | "delete";
  readonly path: string;
  readonly id: string;
  readonly status: "planned" | "internal";
  readonly summary: string;
  readonly credential: Credential;
  /** The scope a key needs (ignored for a session-only or an open route). */
  readonly scope?: string;
  readonly params?: readonly Json[];
  readonly query?: keyof typeof QUERIES;
  readonly request?: keyof typeof REQUESTS;
  readonly idempotent?: boolean;
  /** Success answers: status, description, response component (none: no body). */
  readonly ok: readonly (readonly [string, string, string?])[];
  /** Problem answers that are not the common ones: status → the codes. */
  readonly errors?: Readonly<Record<string, string>>;
}

const security = (d: Def): Json[] | undefined => {
  const scope = d.scope === undefined ? [] : [d.scope];
  switch (d.credential) {
    case "agent":
    case "human":
      return [{ apiKey: scope }];
    case "any":
      return [{ apiKey: scope }, { sessionCookie: [] }];
    case "session":
      return [{ sessionCookie: [] }];
    case "none":
      return [];
  }
};

const queryParams = (name: keyof typeof QUERIES): Json[] => {
  const schema = toJson(QUERIES[name]) as { properties?: Record<string, Json> };
  return Object.entries(schema.properties ?? {}).map(([n, s]) => ({
    name: n,
    in: "query",
    required: false,
    schema: s,
  }));
};

const operation = (d: Def): Json => {
  const secured = d.credential !== "none";
  const parameters = [
    ...(d.params ?? []),
    ...(d.query === undefined ? [] : queryParams(d.query)),
    ...(d.idempotent === true ? [idempotencyKey] : []),
    ...(d.credential === "session" && d.method !== "get" ? [csrfToken] : []),
  ];
  const responses: Record<string, unknown> = {};
  for (const [code, description, schema] of d.ok)
    responses[code] = {
      description,
      ...(schema === undefined ? {} : { content: json(schema) }),
    };
  if (d.request !== undefined || d.query !== undefined || d.idempotent === true)
    responses["400"] = problem("validation_failed or idempotency_key_missing");
  if (secured) {
    responses["401"] = problem("unauthorized");
    responses["403"] = problem(
      d.credential === "session"
        ? "csrf_failed, session_required or account_locked"
        : "forbidden_scope, wrong_principal_kind, account_locked or kill_switch_active",
    );
  }
  if ((d.params ?? []).some((p) => (p as { in?: string }).in === "path"))
    responses["404"] = problem("not_found (generic body: other tenant, other agent or no such id)");
  for (const [code, codes] of Object.entries(d.errors ?? {})) responses[code] = problem(codes);
  responses["429"] = problem("rate_limited", RETRY_HEADERS);
  return {
    operationId: d.id,
    summary: d.summary,
    "x-levyrail-status": d.status,
    ...(secured ? { security: security(d) } : { security: [] }),
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(d.request === undefined
      ? {}
      : { requestBody: { required: true, content: json(d.request) } }),
    responses,
  };
};

const ACTION_ID = pathParam("id");
const DEFS: readonly Def[] = [
  {
    method: "get",
    path: "/v1/actions",
    id: "listActions",
    status: "planned",
    summary: "List the actions the key may see, newest first (spec §4.8)",
    credential: "any",
    scope: "actions:read",
    query: "ListActionsQuery",
    ok: [["200", "A page of actions", "ListActionsResponse"]],
  },
  {
    method: "post",
    path: "/v1/actions/{id}/execution-token",
    id: "issueExecutionToken",
    status: "planned",
    summary: "Permission to execute: the one token of the action (spec §4.2)",
    credential: "agent",
    scope: "actions:write",
    params: [ACTION_ID],
    request: "ExecutionTokenRequest",
    idempotent: true,
    ok: [
      ["201", "Issued", "ExecutionTokenResponse"],
      ["200", "Replay: the same token", "ExecutionTokenResponse"],
    ],
    errors: {
      "409":
        "token_already_issued, idempotency_key_mismatch, action_not_executable or hold_not_startable",
    },
  },
  {
    method: "post",
    path: "/v1/actions/{id}/result",
    id: "reportActionResult",
    status: "planned",
    summary: "Report what happened: outcome and cost, by the execution token (spec §4.3)",
    credential: "agent",
    scope: "actions:write",
    params: [ACTION_ID],
    request: "ReportResultRequest",
    idempotent: true,
    ok: [
      ["201", "Recorded", "ReportResultResponse"],
      ["200", "Replay", "ReportResultResponse"],
    ],
    errors: { "409": "result_already_reported or idempotency_key_mismatch" },
  },
  {
    method: "post",
    path: "/v1/actions/{id}/resolution",
    id: "resolveUnknownAction",
    status: "planned",
    summary: "A person settles an UNKNOWN outcome (human key; spec §4.7)",
    credential: "human",
    scope: "approvals:decide",
    params: [ACTION_ID],
    request: "ResolveUnknownRequest",
    ok: [["200", "Settled", "ResolveUnknownResponse"]],
    errors: { "409": "not_unknown" },
  },
  {
    method: "get",
    path: "/v1/budget",
    id: "getBudget",
    status: "planned",
    summary: "What is left of the budget; holds nothing (spec §4.4)",
    credential: "any",
    scope: "actions:read",
    params: [
      {
        name: "currency",
        in: "query",
        required: false,
        schema: { type: "string", pattern: "^[A-Z]{3}$" },
      },
    ],
    ok: [["200", "Budget", "BudgetStatus"]],
  },
  {
    method: "get",
    path: "/v1/policy",
    id: "getPolicy",
    status: "planned",
    summary: "The active policy version, or none (spec §4.5)",
    credential: "any",
    scope: "actions:read",
    ok: [["200", "The active version", "PolicyVersion"]],
  },
  {
    method: "post",
    path: "/v1/policy/versions",
    id: "publishPolicy",
    status: "planned",
    summary: "Publish a new policy version (human key; spec §4.5)",
    credential: "human",
    scope: "policies:write",
    request: "PublishPolicyRequest",
    ok: [["201", "Published", "PublishPolicyResponse"]],
    errors: { "422": "invalid_policy" },
  },
  {
    method: "get",
    path: "/v1/kill-switch",
    id: "getKillSwitch",
    status: "planned",
    summary: "Which kill switches apply to this org and its keys (spec §4.6)",
    credential: "any",
    scope: "actions:read",
    ok: [["200", "State", "KillSwitchStatus"]],
  },
  {
    method: "post",
    path: "/v1/kill-switch",
    id: "setKillSwitch",
    status: "planned",
    summary: "Switch the org or one key off or on (human key; spec §4.6)",
    credential: "human",
    scope: "kill_switch:write",
    request: "SetKillSwitchRequest",
    ok: [["201", "Recorded", "KillSwitchRecord"]],
  },
  {
    method: "get",
    path: "/v1/usage",
    id: "getUsage",
    status: "planned",
    summary: "Actions counted today against the daily quota (spec §6.5)",
    credential: "any",
    scope: "actions:read",
    ok: [["200", "Counts", "UsageResponse"]],
  },
  {
    method: "post",
    path: "/v1/auth/magic-link",
    id: "requestMagicLink",
    status: "planned",
    summary: "Ask for a sign-in link; the same answer for every address (spec §6.2)",
    credential: "none",
    request: "MagicLinkRequest",
    ok: [["202", "Accepted", "MagicLinkResponse"]],
    errors: { "400": "validation_failed or turnstile_failed" },
  },
  {
    method: "post",
    path: "/v1/auth/magic-link/verify",
    id: "verifyMagicLink",
    status: "planned",
    summary: "Exchange the token of the link for a session (spec §6.2)",
    credential: "none",
    request: "VerifyRequest",
    ok: [["200", "Signed in; cookies set", "VerifyResponse"]],
    errors: { "400": "invalid_token or validation_failed", "403": "account_locked" },
  },
  {
    method: "get",
    path: "/v1/session",
    id: "getSession",
    status: "planned",
    summary: "The signed-in person and org (spec §6.3)",
    credential: "session",
    ok: [["200", "Session", "SessionResponse"]],
  },
  {
    method: "delete",
    path: "/v1/session",
    id: "endSession",
    status: "planned",
    summary: "Sign out; also for an ended session (spec §6.3)",
    credential: "session",
    ok: [["204", "Signed out"]],
  },
  {
    method: "get",
    path: "/v1/api-keys",
    id: "listApiKeys",
    status: "planned",
    summary: "The org's API keys, never a secret (spec §6.4)",
    credential: "session",
    query: "ListApiKeysQuery",
    ok: [["200", "A page of keys", "ListApiKeysResponse"]],
  },
  {
    method: "post",
    path: "/v1/api-keys",
    id: "createApiKey",
    status: "planned",
    summary: "Make an API key; the secret is shown once (spec §6.4)",
    credential: "session",
    request: "CreateApiKeyRequest",
    ok: [["201", "Created, with the secret", "CreateApiKeyResponse"]],
    errors: { "409": "key_limit_reached" },
  },
  {
    method: "post",
    path: "/v1/api-keys/{id}/revoke",
    id: "revokeApiKey",
    status: "planned",
    summary: "Revoke a key at once; already revoked is the same answer (spec §6.4)",
    credential: "session",
    params: [ACTION_ID],
    ok: [["200", "The key, revoked", "ApiKeyV1"]],
  },
  {
    method: "post",
    path: "/v1/actions/{id}/publication",
    id: "setActionPublication",
    status: "planned",
    summary: "Publish or withdraw the public receipt of a verified action (spec §6.6)",
    credential: "session",
    params: [ACTION_ID],
    request: "PublicationRequest",
    ok: [["200", "Recorded", "PublicationResponse"]],
    errors: { "409": "not_publishable" },
  },
  {
    method: "get",
    path: "/public/receipts/{public_id}",
    id: "getPublicReceipt",
    status: "planned",
    summary: "The public receipt of a verified action; the same 404 for anything else (spec §6.6)",
    credential: "none",
    params: [pathParam("public_id", { type: "string" })],
    ok: [["200", "The public receipt", "PublicReceiptV1"]],
  },
];

/** The operations of DEFS, by path then method. */
export const v1Paths = (): Record<string, Record<string, unknown>> => {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const d of DEFS) (paths[d.path] ??= {})[d.method] = operation(d);
  return paths;
};
