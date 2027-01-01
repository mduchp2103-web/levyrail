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

/**
 * The open sets of spec §1.9, by where they are (`Component.path.to[].member`, `[]` for the items
 * of an array, a `oneOf` adds nothing). A name is not enough: `kind` of a key (`agent`, `human`)
 * is closed and `kind` of a cost line is open. An open set is a plain string in an answer, so a
 * value added after the freeze is not a breaking change.
 */
const OPEN_SET_PATHS: ReadonlySet<string> = new Set([
  "ProposeGenericActionResponse.type",
  "ProposeGenericActionResponse.snapshot_schema",
  "ActionReceiptV1.policy.reason",
  "ActionStatusV1.type",
  "ActionReceiptV1.type",
  "ActionReceiptV1.verification.results[].check",
  "ActionReceiptV1.events[].actor.kind",
  "CostLineV1.kind",
  "MoneyAmountV1.basis",
  "PublicReceiptV1.type",
  "PublicReceiptV1.verification.checks[].check",
  "UsageResponse.plan",
  // ADR-018 §6: a verifier treats a key status it does not know as `revoked`
  "ReceiptKeysResponse.keys[].status",
  // ADR-018 §7: a reason a client does not know is shown as the neutral "Not signed"
  "ActionReceiptV1.unsigned_reason",
  "PublicReceiptV1.unsigned_reason",
  // ADR-019 §2.2, ADR-019a §3a.5: a reason a client does not know reads as "not confirmed"
  "ActionReceiptV1.verification.results[].evidence.reason",
  // ADR-028 §2.2, §2.5 (spec §4.19): event types and delivery errors grow; a client shows one it
  // does not know as it is
  "WebhookEndpoint.event_types[]",
  "WebhookDelivery.type",
  "WebhookDelivery.error",
]);

/**
 * The results of a verification: a union of one variant per check this contract knows, each with
 * the evidence of that check. A check is an open set (spec §1.9), so a result of a check the
 * document does not name yet must be valid by the document: a last variant takes any check with
 * its evidence as an object (`anyOf`, since a known check matches two variants). The freeze rule
 * reads `x-levyrail-fallback`: a variant may be added to such a union after the freeze.
 */
const RESULTS_ITEMS = "ActionReceiptV1.verification.results[]";
const anyCheckResult = (known: readonly string[]): Json => ({
  type: "object",
  description:
    "A result of a check this document does not name yet. A client shows it and does not fail on it (spec §1.9).",
  required: ["result_id", "check", "result", "checked_at", "evidence"],
  properties: {
    result_id: { type: "string", format: "uuid" },
    // not the checks the document knows: those are held to their own evidence by their variant
    check: { type: "string", not: { enum: known }, "x-levyrail-open-set": true },
    result: { type: "string", enum: ["pass", "fail", "unknown"] },
    checked_at: { type: "string", format: "date-time" },
    evidence: { type: "object" },
  },
  "x-levyrail-fallback": true,
});

/** A response schema: unknown fields allowed, open sets plain (spec §1.9). */
const open = (node: unknown, path: string): unknown => {
  if (Array.isArray(node)) return node.map((n) => open(n, path));
  if (typeof node !== "object" || node === null) return node;
  const out: Json = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "additionalProperties" && v === false) continue;
    if (k === "anyOf" && path === RESULTS_ITEMS) {
      // [the results of the known checks, the result of an erased action (evidence null)]: one flat
      // union, so that the frozen variants keep their places; the fallback stays the last variant
      const [known, ...rest] = v as Json[];
      const flat = (open(known, path) as Json).anyOf as unknown[];
      out.anyOf = [...flat.slice(0, -1), ...(open(rest, path) as unknown[]), flat.at(-1)];
      continue;
    }
    if (k === "oneOf" && path === RESULTS_ITEMS) {
      const known = (v as Json[]).map(
        (x) => ((x.properties as Record<string, Json>).check as Json).const as string,
      );
      out.anyOf = [...(open(v, path) as unknown[]), anyCheckResult(known)];
      continue;
    }
    if (k === "properties" && typeof v === "object" && v !== null) {
      out[k] = Object.fromEntries(
        Object.entries(v as Json).map(([name, prop]) => {
          const here = `${path}.${name}`;
          const opened = open(prop, here);
          return [name, OPEN_SET_PATHS.has(here) ? asOpenSet(opened) : opened];
        }),
      );
    } else if (k === "items") {
      // the items of an array can be the open set (`Component.list[]`), as a property can
      const here = `${path}[]`;
      const opened = open(v, here);
      out[k] = OPEN_SET_PATHS.has(here) ? asOpenSet(opened) : opened;
    } else out[k] = open(v, path);
  }
  return out;
};
/**
 * What an open set loses: its enum, its pattern and its const. What it keeps: that it is a string.
 * The server's own contract may stay closed (it fails closed on its own answer, a new value ships
 * with the code that writes it); the document promises a client only a string, so a value added
 * after the freeze is not a breaking change.
 */
const asOpenSet = (prop: unknown): unknown => {
  // a nullable open set (`anyOf` of the string and null) opens its string branch
  const branches: unknown = (prop as Json).anyOf;
  if (Array.isArray(branches))
    return {
      ...(prop as Json),
      anyOf: (branches as Json[]).map((b): unknown => (b.type === "null" ? b : asOpenSet(b))),
    };
  const rest: Json = { ...(prop as Json) };
  delete rest.enum;
  delete rest.pattern;
  delete rest.const;
  return { ...rest, "x-levyrail-open-set": true };
};

/** Components that are named, so that a copy of one inside another becomes a `$ref` to it. */
const NAMED = {
  ActionStatusV1: api.ActionStatusV1,
  ApiKeyV1: api.ApiKeyV1,
  MoneyAmountV1: api.MoneyAmountV1,
  CostLineV1: api.CostLineV1,
  CostTotalV1: api.CostTotalV1,
  CostV1: api.CostV1,
  PolicyDocument: api.PolicyDocument,
  VatFacts: api.VatFacts,
  VatInfo: api.VatInfo,
  ReceiptVat: api.ReceiptVat,
  X402Report: api.X402Report,
  ReceiptX402: api.ReceiptX402,
  PublicOutcomeCounts: api.PublicOutcomeCounts,
  ReceiptSignature: api.ReceiptSignature,
} as const;

/** Request components: exactly what a client may send. Response components: what it may rely on. */
const REQUESTS = {
  ProposeGenericActionRequest: api.ProposeGenericActionRequest,
  ExecutionTokenRequest: api.ExecutionTokenRequest,
  ReportResultRequest: api.ReportResultRequest,
  ResolveUnknownRequest: api.ResolveUnknownRequest,
  PublishPolicyRequest: api.PublishPolicyRequest,
  PutPolicyRequest: api.PutPolicyRequest,
  PolicyPreviewRequest: api.PolicyPreviewRequest,
  PolicyDocument: api.PolicyDocument,
  SetKillSwitchRequest: api.SetKillSwitchRequest,
  SetAnomalySettingsRequest: api.SetAnomalySettingsRequest,
  MagicLinkRequest: api.MagicLinkRequest,
  VerifyRequest: api.VerifyRequest,
  SignInCodeVerifyRequest: api.SignInCodeVerifyRequest,
  CreateApiKeyRequest: api.CreateApiKeyRequest,
  SwitchClientRequest: api.SwitchClientRequest,
  CreateClientRequest: api.CreateClientRequest,
  SetMemberRoleRequest: api.SetMemberRoleRequest,
  CreateWebhookEndpointRequest: api.CreateWebhookEndpointRequest,
  SetWebhookEndpointStateRequest: api.SetWebhookEndpointStateRequest,
  ResendWebhookDeliveryRequest: api.ResendWebhookDeliveryRequest,
  PublicationRequest: api.PublicationRequest,
  VerificationPublicationRequest: api.VerificationPublicationRequest,
  VatFacts: api.VatFacts,
  SetWalletLimitRequest: api.SetWalletLimitRequest,
  X402Report: api.X402Report,
  CreateConnectorAccountRequest: api.CreateConnectorAccountRequest,
  OAuthStartForm: api.OAuthStartForm,
  ConnectorOAuthStartRequest: api.ConnectorOAuthStartRequest,
  WoocommerceConnectStartRequest: api.WoocommerceConnectStartRequest,
  WoocommerceConnectCallback: api.WoocommerceConnectCallback,
  MailchimpConnectRequest: api.MailchimpConnectRequest,
  CreateChatLinkRequest: api.CreateChatLinkRequest,
  PutNotificationSettingsRequest: api.PutNotificationSettingsRequest,
  PutReportBrandingRequest: api.PutReportBrandingRequest,
  CreateEmailCheckRequest: api.CreateEmailCheckRequest,
  ConfirmEmailCheckRequest: api.ConfirmEmailCheckRequest,
  PlanReservationRequest: api.PlanReservationRequest,
  CreateConfirmationRequest: api.CreateConfirmationRequest,
  CreateConfirmationLinkRequest: api.CreateConfirmationLinkRequest,
  PutConfirmationEmailRequest: api.PutConfirmationEmailRequest,
  CheckConfirmationEmailRequest: api.CheckConfirmationEmailRequest,
  ConfirmationViewRequest: api.ConfirmationViewRequest,
  ConfirmationConfirmRequest: api.ConfirmationConfirmRequest,
  UndoActionRequest: api.UndoActionRequest,
  SettleHeldCostRequest: api.SettleHeldCostRequest,
  ClearBudgetBlockRequest: api.ClearBudgetBlockRequest,
  CreateVerificationRequest: api.CreateVerificationRequest,
} as const;
const RESPONSES = {
  ProposeGenericActionResponse: api.ProposeGenericActionResponse,
  UndoActionResponse: api.UndoActionResponse,
  VerificationV1: api.VerificationV1,
  ExecutionTokenResponse: api.ExecutionTokenResponse,
  ReportResultResponse: api.ReportResultResponse,
  ResolveUnknownResponse: api.ResolveUnknownResponse,
  BudgetStatus: api.BudgetStatus,
  OpenBudget: api.OpenBudget,
  SettleHeldCostResponse: api.SettleHeldCostResponse,
  ClearBudgetBlockResponse: api.ClearBudgetBlockResponse,
  PolicyVersion: api.PolicyVersion,
  PublishPolicyResponse: api.PublishPolicyResponse,
  PolicyPreviewResponse: api.PolicyPreviewResponse,
  MonthlyReport: api.MonthlyReport,
  ReportBrandingResponse: api.ReportBrandingResponse,
  ReportBranding: api.ReportBranding,
  KillSwitchRecord: api.KillSwitchRecord,
  KillSwitchStatus: api.KillSwitchStatus,
  AnomalyAlertList: api.AnomalyAlertList,
  AnomalySettings: api.AnomalySettings,
  ListActionsResponse: api.ListActionsResponse,
  ActionReceiptV1: api.ActionReceiptV1,
  MagicLinkResponse: api.MagicLinkResponse,
  VerifyResponse: api.VerifyResponse,
  SessionResponse: api.SessionResponse,
  ClientList: api.ClientList,
  SwitchClientResponse: api.SwitchClientResponse,
  CreatedClient: api.CreatedClient,
  ListApiKeysResponse: api.ListApiKeysResponse,
  CreateApiKeyResponse: api.CreateApiKeyResponse,
  ConnectorAccount: api.ConnectorAccount,
  ConnectorAccountList: api.ConnectorAccountList,
  RevokedConnectorAccount: api.RevokedConnectorAccount,
  ConnectorAccountPublicLinks: api.ConnectorAccountPublicLinks,
  UsageResponse: api.UsageResponse,
  PublicationResponse: api.PublicationResponse,
  PublicReceiptV1: api.PublicReceiptV1,
  VerificationPublicationResponse: api.VerificationPublicationResponse,
  PublicVerificationV1: api.PublicVerificationV1,
  ActionStatusV1: api.ActionStatusV1,
  ApiKeyV1: api.ApiKeyV1,
  MoneyAmountV1: api.MoneyAmountV1,
  CostLineV1: api.CostLineV1,
  CostTotalV1: api.CostTotalV1,
  CostV1: api.CostV1,
  VatInfo: api.VatInfo,
  ReceiptVat: api.ReceiptVat,
  WalletLimit: api.WalletLimit,
  WalletLimitList: api.WalletLimitList,
  ReceiptX402: api.ReceiptX402,
  AuthProvidersResponse: api.AuthProvidersResponse,
  ConnectorOAuthStartResponse: api.ConnectorOAuthStartResponse,
  WoocommerceConnectStartResponse: api.WoocommerceConnectStartResponse,
  WoocommerceConnectCallbackResponse: api.WoocommerceConnectCallbackResponse,
  ChatLink: api.ChatLink,
  ChatIdentity: api.ChatIdentity,
  ChatIdentityList: api.ChatIdentityList,
  SlackInstallStartResponse: api.SlackInstallStartResponse,
  SlackInstallationRead: api.SlackInstallationRead,
  NotificationSettings: api.NotificationSettings,
  EmailCheckAccepted: api.EmailCheckAccepted,
  EmailCheckResult: api.EmailCheckResult,
  OnboardingSteps: api.OnboardingSteps,
  OnboardingResponse: api.OnboardingResponse,
  Member: api.Member,
  MembersResponse: api.MembersResponse,
  WebhookEndpoint: api.WebhookEndpoint,
  WebhookEndpointList: api.WebhookEndpointList,
  CreatedWebhookEndpoint: api.CreatedWebhookEndpoint,
  WebhookDelivery: api.WebhookDelivery,
  WebhookDeliveryList: api.WebhookDeliveryList,
  PublicOutcomeCounts: api.PublicOutcomeCounts,
  PublicMetricsResponse: api.PublicMetricsResponse,
  AgentVerifiedRate: api.AgentVerifiedRate,
  VerifiedRateResponse: api.VerifiedRateResponse,
  PlanReservationAccepted: api.PlanReservationAccepted,
  ConfirmationV1: api.ConfirmationV1,
  ConfirmationList: api.ConfirmationList,
  ConfirmationLinkRequestV1: api.ConfirmationLinkRequestV1,
  ConfirmationEmailV1: api.ConfirmationEmailV1,
  ConfirmationViewV1: api.ConfirmationViewV1,
  ConfirmationConfirmedV1: api.ConfirmationConfirmedV1,
  ReceiptSignature: api.ReceiptSignature,
  ReceiptKeysResponse: api.ReceiptKeysResponse,
  AnchorAddressesResponse: api.AnchorAddressesResponse,
  PublicAnchorsResponse: api.PublicAnchorsResponse,
  PublicAnchorPeriod: api.PublicAnchorPeriod,
  // the public projection of this very document (spec §6.6h): its parts are the document's own
  PublicOpenApiDocument: z
    .object({
      openapi: z.string(),
      info: z.object({ title: z.string(), version: z.string() }).loose(),
      paths: z.record(z.string(), z.unknown()),
    })
    .loose(),
} as const;
/** Query objects: each property becomes a query parameter. */
const QUERIES = {
  ListActionsQuery: api.ListActionsQuery,
  ListApiKeysQuery: api.ListApiKeysQuery,
  ReportQuery: api.ReportQuery,
  ListWebhookDeliveriesQuery: api.ListWebhookDeliveriesQuery,
  OpenBudgetQuery: api.OpenBudgetQuery,
  OAuthCallbackQuery: api.OAuthCallbackQuery,
  WoocommerceConnectReturnQuery: api.WoocommerceConnectReturnQuery,
  VerifiedRateQuery: api.VerifiedRateQuery,
  RevokeConnectorAccountQuery: api.RevokeConnectorAccountQuery,
  PublicAnchorsQuery: api.PublicAnchorsQuery,
};

/**
 * Inside `node`, a subtree that is a copy of a named component becomes a `$ref` to it (never the
 * root, which is the component itself). A generator then makes one class, not one per copy. The
 * policy document is sent strict and read open, so it is two components.
 */
const NAMED_JSON: readonly (readonly [string, string])[] = Object.entries(NAMED).map(
  ([name, schema]) => [name, JSON.stringify(toJson(schema))],
);
const named = (node: unknown, self: string, side: "request" | "response"): unknown => {
  if (Array.isArray(node)) return node.map((n) => named(n, self, side));
  if (typeof node !== "object" || node === null) return node;
  const text = JSON.stringify(node);
  for (const [name, schema] of NAMED_JSON)
    if (text === schema)
      return {
        $ref: `#/components/schemas/${name === "PolicyDocument" && side === "response" ? "PolicyDocumentRead" : name}`,
      };
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, named(v, self, side)]));
};
/** A member of a usage object never names a tenant or a user (spec §4.3, hard rule 2). */
const PRINCIPAL_KEYS = ["org_id", "client_id", "agent_id", "user_id", "tenant", "tenant_id"];
const refuseTenantKeys = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(refuseTenantKeys);
  if (typeof node !== "object" || node === null) return node;
  return Object.fromEntries(
    Object.entries(node).map(([k, v]) => [
      k,
      k === "propertyNames" && typeof v === "object" && v !== null && "pattern" in v
        ? { ...v, not: { enum: PRINCIPAL_KEYS } }
        : refuseTenantKeys(v),
    ]),
  );
};

/** `$defs` of a generated schema (a recursive JSON value) become components: no `#/$defs` ref. */
const hoist = (name: string, root: Json): { schema: Json; extra: Record<string, Json> } => {
  const defs = (root.$defs ?? {}) as Record<string, Json>;
  const target = (key: string) => (key.startsWith("__schema") ? "JsonValue" : `${name}${key}`);
  const rewrite = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(rewrite);
    if (typeof node !== "object" || node === null) return node;
    return Object.fromEntries(
      Object.entries(node).map(([k, v]) => [
        k,
        k === "$ref" && typeof v === "string" && v.startsWith("#/$defs/")
          ? `#/components/schemas/${target(v.slice("#/$defs/".length))}`
          : rewrite(v),
      ]),
    );
  };
  const rest: Json = { ...root };
  delete rest.$defs;
  return {
    schema: rewrite(rest) as Json,
    // A recursive JSON value is written as the schema that accepts any value: a generator cannot
    // make a type that refers to itself inside `components["schemas"]` (TypeScript refuses it), and
    // "any JSON" is what it means.
    extra: Object.fromEntries(
      Object.entries(defs).map(([k, v]) => [
        target(k),
        k.startsWith("__schema") ? { description: "Any JSON value." } : (rewrite(v) as Json),
      ]),
    ),
  };
};

const EXTRA: Record<string, Json> = {};
const withRefs = (name: string, schema: z.ZodType, side: "request" | "response"): Json => {
  const { schema: root, extra } = hoist(name, toJson(schema));
  Object.assign(EXTRA, extra);
  return Object.fromEntries(
    Object.entries(root).map(([k, v]) => [k, refuseTenantKeys(named(v, name, side))]),
  );
};

/** The `Problem` of RFC 9457 with the members of spec §1.7. `code` is an open set (spec §1.9). */
const PROBLEM: Json = {
  type: "object",
  required: ["type", "title", "status", "code", "retryable"],
  properties: {
    type: { type: "string", description: "`https://levyrail.com/problems/<code>`" },
    title: { type: "string" },
    status: { type: "integer", minimum: 400, maximum: 599 },
    detail: { type: "string" },
    instance: { type: "string" },
    code: {
      type: "string",
      description:
        "Stable and machine-readable; branch on it. An open set: the codes of spec §1.7, §4.10 and §6.7 today, and a client treats one it does not know as an unknown error.",
      "x-levyrail-open-set": true,
    },
    retryable: {
      type: "boolean",
      description: "Whether the same request may succeed later (spec §1.8).",
    },
    remediation: { type: "string", description: "What to do about it, in a sentence." },
    errors: {
      type: "array",
      description: "Field errors of a `validation_failed`.",
      items: {
        type: "object",
        required: ["path", "message"],
        properties: { path: { type: "string" }, message: { type: "string" } },
      },
    },
    scope: {
      type: "string",
      description: "Of a `kill_switch_active`: which switch applies, `global`, `org` or `api_key`.",
    },
    required_role: {
      type: "string",
      description:
        "Of an `insufficient_role`: the least role the route needs, `viewer`, `approver`, `admin` or `owner` (ADR-017 §2.2; spec §6.3b).",
    },
    current_receipt_version: {
      type: "integer",
      minimum: 1,
      description:
        "Of a `receipt_version_changed`, and always there: the receipt's version now (ADR-034 §3.2; spec §6.6j).",
    },
    limit: {
      type: "string",
      description:
        "Of a `wallet_limit_exceeded`: which limit the payment broke, `per_payment`, `per_day` or `per_month`.",
    },
    reason: {
      type: "string",
      enum: [...api.NOT_UNDOABLE_REASONS],
      description:
        "Of a `not_undoable`, and always there: why the action cannot be undone (ADR-020 §3.4; spec §4.1b).",
    },
    rows: {
      type: "integer",
      minimum: 0,
      description:
        "Of an `export_too_large`: the number of rows of the month asked for (ADR-027 §2.7; spec §4.12b).",
    },
    held: {
      type: "string",
      description:
        "Of a `wallet_limit_exceeded` for `per_day` or `per_month`: how much of that limit pending proposals hold, atomic units of the asset, a decimal string.",
    },
  },
};

/** A response of the implemented routes, open like every response (spec §1.5, §1.9). */
export const openResponse = (name: string, schema: Json): Json => open(schema, name) as Json;

export const v1Schemas = (): Record<string, unknown> => {
  const requests = Object.fromEntries(
    Object.entries(REQUESTS).map(([n, s]) => [n, withRefs(n, s, "request")]),
  );
  const responses = Object.fromEntries(
    Object.entries(RESPONSES).map(([n, s]) => [n, open(withRefs(n, s, "response"), n)]),
  );
  return {
    Problem: PROBLEM,
    ...requests,
    ...responses,
    PolicyDocumentRead: open(toJson(api.PolicyDocument), "PolicyDocumentRead"),
    // what `$defs` of the generated schemas became (a recursive JSON value)
    ...Object.fromEntries(Object.entries(EXTRA).map(([n, s]) => [n, open(s, n)])),
  };
};

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
/** A union of requests is `oneOf` (strict bodies); a union of responses is `anyOf`: a variant that gains a field must not stop matching (spec §1.5). */
const json = (name: string | readonly string[], side: "request" | "response" = "response") => ({
  "application/json": {
    schema:
      typeof name === "string"
        ? ref(name)
        : { [side === "request" ? "oneOf" : "anyOf"]: name.map(ref) },
  },
});
const problem = (description: string, headers?: Json) => ({
  description,
  content: { "application/problem+json": { schema: ref("Problem") } },
  ...(headers === undefined ? {} : { headers }),
});

const RETRY_HEADERS = {
  "Retry-After": {
    description: "Seconds to wait; never retry sooner (spec §1.8, §6.5). Always present.",
    required: true,
    schema: { type: "integer", minimum: 1 },
  },
  "RateLimit-Limit": { schema: { type: "integer" } },
  "RateLimit-Remaining": { schema: { type: "integer" } },
  "RateLimit-Reset": { schema: { type: "integer", minimum: 1 } },
};

/** What a 401 asks for on a route a key can call (spec §1.2). */
const WWW_AUTHENTICATE = {
  "WWW-Authenticate": {
    description: "`Bearer`: send the API key as `Authorization: Bearer <key>`.",
    schema: { type: "string" },
  },
};

/**
 * An RFC 9651 string: double quotes round 1 to 255 printable ASCII characters, `\"` and `\\` the
 * only escapes (the same grammar as `parseIdempotencyKey`). A bare value is `400`. At most 512
 * characters are written: 255 characters, each escaped, and the quotes.
 */
const IDEMPOTENCY_KEY_PATTERN = '^"([ !#-\\[\\]-~]|\\\\["\\\\]){1,255}"$';
const idempotencyKey = {
  name: "Idempotency-Key",
  in: "header",
  required: true,
  description:
    'An RFC 9651 string, quotes included: `"8e03978e-40d5-43e8-bc93-6894a57f9324"`; 1 to 255 printable ASCII characters once unquoted. Same key and same input → the original answer; other input → 409 idempotency_key_mismatch (a route that keeps no fingerprint of its body, the execution token, answers the same token whatever the body: spec §4.2). A key sent with an agent key must not start with `user:` (reserved for keys sent by a person): 400 validation_failed. On `POST /v1/actions/{id}/undo` and `POST /v1/verifications`, a key sent by a session or a human key is 1 to 213 characters. On `POST /v1/verifications`, the unquoted key is printable ASCII from `!` to `~`, no space: a space is 400 validation_failed.',
  schema: { type: "string", pattern: IDEMPOTENCY_KEY_PATTERN, maxLength: 512 },
};
const csrfToken = (required: boolean) => ({
  name: "X-CSRF-Token",
  in: "header",
  required,
  description: required
    ? "The `csrf_token` of sign-in; missing or wrong is 403 csrf_failed."
    : "The `csrf_token` of sign-in. Required when the request is made with the session cookie (missing or wrong is 403 csrf_failed); a key does not send it.",
  schema: { type: "string" },
});
/** The tag of the session of an answer (ADR-005 §9): never required, a key's answer has none. */
const SESSION_TAG = {
  description:
    "An opaque tag of the session the cookie named (ADR-005 §9, spec §6.3): the same for the life of one session, different between two sessions, no tenant id in it. Present on every answer to a request whose cookie named a live session (also `403`, `404`, `409`, `429`); not on an answer to a request without a cookie, with an invalid cookie or with an API key.",
  required: false,
  schema: { type: "string", minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" },
};
const expectedSession = {
  name: "Levyrail-Expected-Session",
  in: "header",
  required: false,
  description:
    "The `Levyrail-Session` tag of the session the page is showing (ADR-005 §9). When it is sent with the session cookie and is not that session's tag, the answer is `409 session_changed` and nothing is written. Optional; ignored with an API key. It can make a request fail, never widen or redirect one.",
  schema: { type: "string" },
};
const pathParam = (
  name: string,
  schema: Json = { type: "string", format: "uuid" },
  description?: string,
) => ({
  name,
  in: "path",
  required: true,
  ...(description === undefined ? {} : { description }),
  schema,
});

/** Who may call, as the Kind column of spec §2: an agent key, a human key, either key or a session, a session only, no one. */
type Credential = "agent" | "human" | "any" | "session" | "none";

interface Def {
  readonly method: "get" | "post" | "put" | "delete";
  readonly path: string;
  readonly id: string;
  readonly status: "implemented" | "planned" | "internal";
  readonly summary: string;
  readonly credential: Credential;
  /**
   * `dashboard`: the route is the dashboard's, not the agent surface (spec §0, §6): SDKs, the MCP
   * server and the templates leave it out. `status` is still its life cycle (planned → implemented).
   */
  readonly audience?: "dashboard";
  /** The scope a key needs (ignored for a session-only or an open route). */
  readonly scope?: string;
  /** Scopes of which one is enough, each its own alternative (overrides `scope`). */
  readonly scopes?: readonly string[];
  readonly params?: readonly Json[];
  readonly query?: keyof typeof QUERIES;
  /** The request component, or the variants of a `oneOf`. */
  readonly request?: string | readonly string[];
  /** The body may be left out (every member of it is optional). */
  readonly optionalBody?: boolean;
  /** The body is an HTML form (`application/x-www-form-urlencoded`), not JSON. */
  readonly form?: boolean;
  readonly idempotent?: boolean;
  /** The success answer sets the session cookie, so it carries the tag of the new session (ADR-005 §9). */
  readonly setsSession?: boolean;
  /** A read that asks for the CSRF token all the same (ADR-005 §2.9: every call on the API keys). */
  readonly csrfOnRead?: boolean;
  /** `Retry-After` of a 503 is named but not promised (no code sets it yet). */
  readonly retryAfterOptional?: boolean;
  /** A kill switch stops this operation (`403 kill_switch_active`, spec §4.6). */
  readonly killSwitch?: boolean;
  /** The 403 codes of a route that answers fewer than its credential kind implies. */
  readonly forbiddenCodes?: string;
  /** Success answers: status, description, response component or variants (none: no body). */
  readonly ok: readonly (readonly [
    string,
    string,
    (string | readonly string[] | undefined)?,
    Json?,
  ])[];
  /** Problem answers that are not the common ones: status → the codes. */
  readonly errors?: Readonly<Record<string, string>>;
}

const security = (d: Def): Json[] => {
  const scopes = d.scopes ?? (d.scope === undefined ? [] : [d.scope]);
  const alternatives = scopes.length > 0 ? scopes.map((s) => ({ apiKey: [s] })) : [{ apiKey: [] }];
  switch (d.credential) {
    case "agent":
      return alternatives;
    case "human":
    case "any":
      return [...alternatives, { sessionCookie: [] }];
    case "session":
      return [{ sessionCookie: [] }];
    case "none":
      return [];
  }
};

/** A query parameter of the document: `limit` is a number to a client, plain digits on the wire. */
const queryParams = (name: keyof typeof QUERIES): Json[] => {
  const schema = toJson(QUERIES[name]) as { properties?: Record<string, Json> };
  return Object.entries(schema.properties ?? {}).map(([n, s]) => ({
    name: n,
    in: "query",
    required: false,
    schema: n === "limit" ? { type: "integer", minimum: 1, maximum: 100, default: 25 } : s,
  }));
};

const operation = (d: Def): Json => {
  const secured = d.credential !== "none";
  const cookie = d.credential !== "agent" && d.credential !== "none";
  const write = d.method !== "get";
  const parameters = [
    ...(d.params ?? []),
    ...(d.query === undefined ? [] : queryParams(d.query)),
    ...(d.idempotent === true ? [idempotencyKey] : []),
    ...(cookie && (write || d.csrfOnRead === true) ? [csrfToken(d.credential === "session")] : []),
    ...(cookie && write ? [expectedSession] : []),
  ];
  const hasQuery = d.query !== undefined || (d.params ?? []).some((p) => p.in === "query");
  const responses: Record<string, unknown> = {};
  for (const [code, description, schema, headers] of d.ok)
    responses[code] = {
      description,
      ...(headers === undefined ? {} : { headers }),
      ...(schema === undefined ? {} : { content: json(schema) }),
    };
  if (d.request !== undefined || hasQuery || d.idempotent === true)
    responses["400"] = problem(
      [
        "validation_failed",
        ...(d.idempotent === true ? ["idempotency_key_missing"] : []),
        ...(cookie ? ["ambiguous_credentials (a cookie and an Authorization header)"] : []),
      ].join(", "),
    );
  else if (cookie)
    responses["400"] = problem("ambiguous_credentials (a cookie and an Authorization header)");
  if (secured) {
    responses["401"] = problem(
      "unauthorized",
      d.credential === "session" ? undefined : WWW_AUTHENTICATE,
    );
    // `account_locked` is on every route; a kill switch stops propose and token requests only
    // (spec §4.6); a CSRF token is asked for a write made with the cookie (spec §6.1).
    responses["403"] = problem(
      d.forbiddenCodes !== undefined
        ? d.forbiddenCodes
        : d.credential === "session"
          ? `${write || d.csrfOnRead === true ? "csrf_failed, " : ""}session_required or account_locked`
          : `forbidden_scope, ${d.credential === "any" ? "" : "wrong_principal_kind, "}account_locked${
              d.killSwitch === true ? " or kill_switch_active" : ""
            }${cookie && write ? " (also csrf_failed, with a cookie)" : ""}`,
    );
  }
  if ((d.params ?? []).some((p) => p.in === "path"))
    responses["404"] = problem("not_found (generic body: other tenant, other agent or no such id)");
  responses["429"] = problem("rate_limited", RETRY_HEADERS);
  // (a route that names its own 429 codes, `quota_exceeded`, still says how long to wait)
  const sessionChanged =
    ", or session_changed (Levyrail-Expected-Session is not the session's tag)";
  for (const [code, codes] of Object.entries(d.errors ?? {}))
    responses[code] = problem(
      // `default` does not apply to a status a route declares, so its own 409 says it
      code === "409" && cookie && write ? codes + sessionChanged : codes,
      code === "429"
        ? RETRY_HEADERS
        : code === "503"
          ? {
              "Retry-After":
                d.retryAfterOptional === true
                  ? { ...RETRY_HEADERS["Retry-After"], required: false }
                  : RETRY_HEADERS["Retry-After"],
            }
          : undefined,
    );
  responses.default = problem(
    `Any other problem, for example 500 internal or 503 service_unavailable${
      cookie && write && d.errors?.["409"] === undefined ? ", or 409" + sessionChanged.slice(4) : ""
    }: always application/problem+json, with the \`code\` and \`retryable\` that say what to do`,
  );
  // The tag names the session of a cookie: on every answer to a request that can carry one (a key's
  // answer has none), and on the answer of verify that sets the cookie (its 400 and 403 have no session).
  for (const [code, r] of Object.entries(responses)) {
    if (!cookie && !(d.setsSession === true && code === "200")) continue;
    const answer = r as { headers?: Json };
    answer.headers = { ...answer.headers, "Levyrail-Session": SESSION_TAG };
  }
  return {
    operationId: d.id,
    summary: d.summary,
    "x-levyrail-status": d.status,
    "x-levyrail-kind": d.credential,
    ...(d.audience === undefined ? {} : { "x-levyrail-audience": d.audience }),
    security: security(d),
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(d.request === undefined
      ? {}
      : {
          requestBody: {
            required: d.optionalBody !== true,
            content:
              d.form === true
                ? {
                    "application/x-www-form-urlencoded": json(d.request, "request")[
                      "application/json"
                    ],
                  }
                : json(d.request, "request"),
          },
        }),
    responses,
  };
};

/** A session write that needs `admin` (ADR-017 §2.2), the role read before the body (spec §6.3b). */
const ADMIN_WRITE_403 =
  "csrf_failed, wrong_principal_kind (an agent key), session_required (a person's key), insufficient_role (ADR-017 §2.2: below admin; required_role names it) or account_locked";
const ACTION_ID = pathParam("id");
const BUDGET_OPERATION_ID = pathParam(
  "operation_id",
  undefined,
  "The `operation_id` of a held cost, as `GET /v1/budget/open` gives it.",
);
const BUDGET_BLOCK_ID = pathParam("block_id", undefined, "The `block_id` of a budget block.");
const BUDGET_OPEN_403 =
  "wrong_principal_kind (an agent key), session_required (a person's key), insufficient_role (below owner; required_role names it) or account_locked";
const BUDGET_DECIDE_403 = `csrf_failed, ${BUDGET_OPEN_403}`;
const CONFIRM_403 =
  "csrf_failed, wrong_principal_kind (an agent key), session_required (a person's key), insufficient_role (below approver in the receipt's client org; required_role names it), not_agency_member (no row in the account org; no required_role) or account_locked";
const CONFIRM_EMAIL_403 =
  "csrf_failed, wrong_principal_kind (an agent key), session_required (a person's key), insufficient_role (below admin; required_role names it), not_agency_member (no row in the account org; no required_role) or account_locked";
const CONNECTOR_ACCOUNT_ID = pathParam("id", undefined, "The id of a connector account.");
const PROVIDER = (which: string) =>
  pathParam("provider", { type: "string", pattern: "^[a-z][a-z0-9_]{0,31}$" }, which);
const LOCATION = (where: string) => ({
  Location: { description: where, required: true, schema: { type: "string" } },
});
const CHAT_IDENTITY_ID = pathParam(
  "id",
  undefined,
  "The id of one of the caller's chat identities.",
);
/** The three client routes of ADR-005 §12 (spec §6.3a): who is refused, and the shared bucket. */
const clientRoute403 = (locked: string) =>
  `csrf_failed, wrong_principal_kind (an agent key), session_required (a person's key) or account_locked (${locked})`;
const CLIENT_ROUTE_429 =
  "rate_limited (per session and per IP; the add and the switch also share one bucket of 30 per person per hour)";
// ADR-028 §2.6 (spec §4.19): every webhook route is a session's; an agent key and a person's key
// are refused as on the other session routes (the same words as MEMBERS_403 below), and every write
// asks for the CSRF token, as does the endpoint list.
const WEBHOOKS_403 =
  "csrf_failed, wrong_principal_kind (an agent key), session_required (a person's key) or account_locked";
const WEBHOOKS_WRITE_403 = `${WEBHOOKS_403}, or insufficient_role (ADR-017 §2.2: below admin; required_role names it)`;
const WEBHOOK_ENDPOINT_ID = pathParam("id", undefined, "The endpoint's id.");
const WEBHOOK_EVENT_ID = pathParam(
  "event_id",
  { type: "string", pattern: (toJson(api.WebhookEventId) as { pattern: string }).pattern },
  "The textual event id of ADR-028 §2.2, as the delivery list gives it (for example `execution:<id>`).",
);
const WEBHOOK_404 =
  "not_found (generic body: another org's endpoint or event, no such id, or a pair with no delivery)";
const WEBHOOK_ENDPOINT_404 = "not_found (generic body: another org's endpoint, or no such id)";
const WEBHOOK_LIMITED = {
  "429": "rate_limited (10 a minute per org, `test` and `resend` together), with `Retry-After`",
  "503": "service_unavailable (the rate limiter cannot be read; nothing written)",
};
/** The member routes of ADR-017 (spec §6.3b): who is refused before the role is looked at. */
const MEMBERS_403 =
  "csrf_failed, wrong_principal_kind (an agent key), session_required (a person's key) or account_locked";
const MEMBER_USER_ID = pathParam(
  "user_id",
  undefined,
  "The user id of a member of the session's org (`user_id` of `GET /v1/members`).",
);
/** The Slack installation routes of the session (spec §4.15; F2 §6): who is refused. */
const SLACK_INSTALL_403 =
  "csrf_failed, wrong_principal_kind (an agent key), session_required (a person's key) or account_locked";
const DEFS: readonly Def[] = [
  // The routes that run today answer the public v1 shapes (`ActionStatusV1`, `ActionReceiptV1`),
  // for a managed and a delegated action alike (LEV-014, issue #351).
  {
    method: "get",
    path: "/v1/actions/{id}",
    id: "getAction",
    status: "implemented",
    summary: "Current state of an action (agent key: own actions; human key: the org's)",
    credential: "any",
    scope: "actions:read",
    params: [ACTION_ID],
    ok: [["200", "State", "ActionStatusV1"]],
  },
  {
    method: "get",
    path: "/v1/actions/{id}/receipt",
    id: "getActionReceipt",
    status: "implemented",
    summary: "Receipt: four separate axes, events, approver; money as micro-unit strings",
    credential: "any",
    scope: "receipts:read",
    params: [ACTION_ID],
    ok: [["200", "Receipt", "ActionReceiptV1"]],
  },
  {
    method: "post",
    path: "/v1/workflows",
    id: "openWorkflow",
    status: "internal",
    summary: "Open a workflow and take one free draft of the site (agent key)",
    credential: "agent",
    scope: "workflows:write",
    request: "OpenWorkflowRequest",
    idempotent: true,
    ok: [
      ["201", "Created", "OpenWorkflowResponse"],
      ["200", "Replay", "OpenWorkflowResponse"],
    ],
    errors: { "409": "idempotency_key_mismatch or no_draft_available" },
  },
  {
    method: "post",
    path: "/v1/actions",
    id: "proposeAction",
    status: "implemented",
    summary: "Propose an action (agent key). Delegated, generic: the public contract (spec §4.1).",
    credential: "agent",
    scope: "actions:write",
    request: ["ProposeGenericActionRequest", "ProposeActionRequest"],
    killSwitch: true,
    idempotent: true,
    ok: [
      ["201", "Created", ["ProposeGenericActionResponse", "ProposeActionResponse"]],
      ["200", "Replay", ["ProposeGenericActionResponse", "ProposeActionResponse"]],
    ],
    errors: {
      "403":
        "forbidden_scope, wrong_principal_kind, execution_mode_not_allowed, kill_switch_active or account_locked",
      "409":
        "idempotency_key_mismatch, draft_not_editable, action_already_open, budget_exceeded, budget_blocked, wallet_not_registered, wallet_recipient_not_allowed, wallet_limit_exceeded (an `x402.payment` only; `limit` names which limit, spec §4.14) or policy_changed (the org's policy changed while proposing: send it again)",
      "422":
        "invalid_expiry, unknown_action_type, invalid_payload, budget_unavailable or sandbox_type_unsupported (a sandbox key proposes only http.request and custom.*, spec §4.16)",
      "429": "rate_limited or quota_exceeded",
      "502": "cms_unavailable",
    },
  },
  {
    method: "post",
    path: "/v1/actions/{id}/undo",
    id: "undoAction",
    status: "implemented",
    summary:
      "Propose the undo of an action (ADR-020 §3.5, spec §4.1b): an agent key for its own actions; a session or human key of an approver for managed actions",
    credential: "any",
    scopes: ["actions:write", "approvals:decide"],
    params: [ACTION_ID],
    request: "UndoActionRequest",
    optionalBody: true,
    killSwitch: true,
    idempotent: true,
    ok: [
      ["201", "Created: the undo, pending approval or denied", "UndoActionResponse"],
      ["200", "Replay", "UndoActionResponse"],
    ],
    errors: {
      "403":
        "csrf_failed (a session without its token), forbidden_scope, session_required (a person's key where the session rule applies), insufficient_role (below approver; required_role names it), kill_switch_active or account_locked",
      "404": "not_found (generic body: another agent's or org's action, or no such id)",
      "409":
        "not_undoable (the problem has `reason`, spec §4.1b), undo_exists, target_busy (another action on the same post is open), idempotency_key_mismatch, budget_exceeded, budget_blocked or policy_changed",
      "422":
        "sandbox_type_unsupported (a sandbox undo of a delegated type, as its original type would be, spec §4.16) or budget_unavailable (no budget in the currency of a delegated undo's zero hold)",
      "429": "rate_limited or quota_exceeded",
    },
  },
  {
    method: "post",
    path: "/v1/verifications",
    id: "createVerification",
    status: "implemented",
    summary:
      "Verify an action Levyrail did not run (ADR-032, spec §4.20): Levyrail reads the source and answers a verdict, signed within seconds. An agent key (actions:write), or a person of role approver or above by human key (approvals:decide) or session, the role read at each call (ADR-032 §3.2: no new scope)",
    credential: "any",
    scopes: ["actions:write", "approvals:decide"],
    request: "CreateVerificationRequest",
    idempotent: true,
    ok: [
      ["201", "Created: the read ended within the wait, with its verdict", "VerificationV1"],
      ["202", "Created: still reading (state reading, no verdict yet)", "VerificationV1"],
      ["200", "Replay: the record's current state, as GET answers it", "VerificationV1"],
    ],
    errors: {
      "403":
        "csrf_failed (a session without its token), forbidden_scope (an agent key without actions:write), insufficient_role (below approver; required_role names it) or account_locked",
      "404": "not_found (an unknown account, or another org's)",
      "409": "idempotency_key_mismatch",
      "422":
        "type_not_verifiable, object_required, object_mismatch, object_not_accepted, invalid_since, account_mismatch, sandbox_not_verifiable or invalid_payload",
      "429": "rate_limited or quota_exceeded (the day's verifications, spec §6.5)",
    },
  },
  {
    method: "get",
    path: "/v1/verifications/{id}",
    id: "getVerification",
    status: "implemented",
    summary:
      "A verification's current state, verdict and signature (agent key: its own agent's; a person: the org's)",
    credential: "any",
    // every key holds actions:read, so a key that verifies can poll its own 202 (spec §4.20)
    scope: "actions:read",
    params: [pathParam("id", undefined, "The verification_id.")],
    ok: [["200", "State", "VerificationV1"]],
  },
  // ADR-034 §3: confirmations by agency and client (spec §6.6j). A statement recorded and signed by
  // Levyrail, never the person's own signature, and no verification of its own (rules 6, 10).
  {
    method: "get",
    path: "/v1/actions/{id}/confirmations",
    id: "listActionConfirmations",
    status: "implemented",
    summary:
      "Every confirmation and withdrawal of the action receipt, oldest first, with its JWS once signed, and each confirmation's latest state; no person, no address (spec §6.6j; ADR-034 §3.2)",
    credential: "any",
    scope: "receipts:read",
    params: [pathParam("id", undefined, "The action id.")],
    ok: [["200", "The list", "ConfirmationList"]],
    errors: {
      "404": "not_found (generic body: other tenant, other agent or no such id)",
    },
  },
  {
    method: "post",
    path: "/v1/actions/{id}/confirmations",
    id: "createActionConfirmation",
    status: "implemented",
    summary:
      "Confirm the action receipt as the agency, or withdraw an agency confirmation; recorded and signed by Levyrail, not the person's signature (session; spec §6.6j; ADR-034 §3)",
    credential: "session",
    audience: "dashboard",
    params: [pathParam("id", undefined, "The action id.")],
    request: "CreateConfirmationRequest",
    forbiddenCodes: CONFIRM_403,
    ok: [
      ["201", "The confirmation or withdrawal; its JWS follows from the worker", "ConfirmationV1"],
    ],
    errors: {
      "404": "not_found (generic body: another org's receipt, or no such id)",
      "409":
        "not_confirmable (confirming a receipt that is not VERIFIED and signed; never a withdrawal), already_confirmed (an agency confirmation is active), not_withdrawable (withdraws names no active agency confirmation of this receipt) or receipt_version_changed (receipt_version is not the current one, which current_receipt_version gives; show it and ask again)",
    },
  },
  {
    method: "post",
    path: "/v1/actions/{id}/confirmation-requests",
    id: "createActionConfirmationRequest",
    status: "implemented",
    summary:
      "E-mail the client org's checked address a single-use link to confirm the action receipt; the client is the receipt's own org (session; spec §6.6j; ADR-034 §3.2)",
    credential: "session",
    audience: "dashboard",
    params: [pathParam("id", undefined, "The action id.")],
    request: "CreateConfirmationLinkRequest",
    forbiddenCodes: CONFIRM_403,
    ok: [["201", "The request; the address is not in the answer", "ConfirmationLinkRequestV1"]],
    errors: {
      "404": "not_found (generic body: another org's receipt, or no such id)",
      "409":
        "not_confirmable (not VERIFIED and signed, and the client has no active confirmation to withdraw), confirmation_email_unchecked or confirmation_request_open",
      "429":
        "rate_limited (20 requests per org per hour: Retry-After 3600, late but never early; or the per-session limit, with its own Retry-After)",
    },
  },
  {
    method: "get",
    path: "/v1/verifications/{id}/confirmations",
    id: "listVerificationConfirmations",
    status: "implemented",
    summary:
      "Every confirmation and withdrawal of the verification receipt, oldest first, with its JWS once signed, and each confirmation's latest state; no person, no address (spec §6.6j; ADR-034 §3.2)",
    credential: "any",
    scope: "receipts:read",
    params: [pathParam("id", undefined, "The verification id.")],
    ok: [["200", "The list", "ConfirmationList"]],
    errors: {
      "404": "not_found (generic body: other tenant, other agent or no such id)",
    },
  },
  {
    method: "post",
    path: "/v1/verifications/{id}/confirmations",
    id: "createVerificationConfirmation",
    status: "implemented",
    summary:
      "Confirm the verification receipt as the agency, or withdraw an agency confirmation; recorded and signed by Levyrail, not the person's signature (session; spec §6.6j; ADR-034 §3)",
    credential: "session",
    audience: "dashboard",
    params: [pathParam("id", undefined, "The verification id.")],
    request: "CreateConfirmationRequest",
    forbiddenCodes: CONFIRM_403,
    ok: [
      ["201", "The confirmation or withdrawal; its JWS follows from the worker", "ConfirmationV1"],
    ],
    errors: {
      "404": "not_found (generic body: another org's receipt, or no such id)",
      "409":
        "not_confirmable (confirming a receipt that is not VERIFIED and signed; never a withdrawal), already_confirmed (an agency confirmation is active), not_withdrawable (withdraws names no active agency confirmation of this receipt) or receipt_version_changed (receipt_version is not the current one, which current_receipt_version gives; show it and ask again)",
    },
  },
  {
    method: "post",
    path: "/v1/verifications/{id}/confirmation-requests",
    id: "createVerificationConfirmationRequest",
    status: "implemented",
    summary:
      "E-mail the client org's checked address a single-use link to confirm the verification receipt; the client is the receipt's own org (session; spec §6.6j; ADR-034 §3.2)",
    credential: "session",
    audience: "dashboard",
    params: [pathParam("id", undefined, "The verification id.")],
    request: "CreateConfirmationLinkRequest",
    forbiddenCodes: CONFIRM_403,
    ok: [["201", "The request; the address is not in the answer", "ConfirmationLinkRequestV1"]],
    errors: {
      "404": "not_found (generic body: another org's receipt, or no such id)",
      "409":
        "not_confirmable (not VERIFIED and signed, and the client has no active confirmation to withdraw), confirmation_email_unchecked or confirmation_request_open",
      "429":
        "rate_limited (20 requests per org per hour: Retry-After 3600, late but never early; or the per-session limit, with its own Retry-After)",
    },
  },
  {
    method: "put",
    path: "/v1/client-org/confirmation-email",
    id: "putConfirmationEmail",
    status: "implemented",
    summary:
      "Set the client org's confirmation address; stored unchecked until its e-mailed 6-digit code is checked (session, admin; spec §6.6j; ADR-034 §3.2)",
    credential: "session",
    audience: "dashboard",
    request: "PutConfirmationEmailRequest",
    forbiddenCodes: CONFIRM_EMAIL_403,
    ok: [
      [
        "200",
        "The address in its normal form: `unchecked` (a new 6-digit code is e-mailed once, after the commit), or `checked` when it was the checked address already (nothing is sent, nothing changes)",
        "ConfirmationEmailV1",
      ],
    ],
    errors: {
      "429":
        "rate_limited (5 code e-mails per client org and 3 per address an hour, counted after the role and the membership; a PUT that ends unchanged counts; Retry-After)",
    },
  },
  {
    method: "post",
    path: "/v1/client-org/confirmation-email/check",
    id: "checkConfirmationEmail",
    status: "implemented",
    summary:
      "Check the address with its code: valid 30 minutes, 5 attempts (session, admin; spec §6.6j; ADR-034 §3.2)",
    credential: "session",
    audience: "dashboard",
    request: "CheckConfirmationEmailRequest",
    forbiddenCodes: CONFIRM_EMAIL_403,
    ok: [["200", "The address, checked", "ConfirmationEmailV1"]],
    errors: {
      "409":
        "code_invalid (the same body for a wrong, an expired and an exhausted code; a new PUT sends a new code)",
    },
  },
  {
    method: "get",
    path: "/v1/actions/{id}/evidence-pack",
    id: "getActionEvidencePack",
    status: "implemented",
    summary:
      "An action receipt's evidence pack (spec §6.6i; ADR-034 §4): `snapshot/` only for a session of approver or above, else listed as withheld",
    credential: "any",
    scope: "receipts:read",
    params: [pathParam("id")],
    ok: [
      [
        "200",
        "The pack: a ZIP whose `manifest.json` follows `EvidencePackManifest` and whose `manifest.jws` signs `levyrail.evidence_pack.v1` (ADR-034 §4.2)",
        undefined,
        {
          "Content-Type": { schema: { type: "string", const: "application/zip" } },
          "Content-Disposition": {
            schema: {
              type: "string",
              pattern: '^attachment; filename="levyrail-evidence-[A-Za-z0-9_-]{1,64}\\.zip"$',
            },
          },
          "Cache-Control": { schema: { type: "string", const: "no-store" } },
          "X-Content-Type-Options": { schema: { type: "string", const: "nosniff" } },
        },
      ],
    ],
    errors: {
      "404": "not_found (outside the receipt's visibility, spec §1.4)",
      "413": "pack_too_large (over 25 MiB; never built in part)",
      "503":
        "service_unavailable (a key that signed the receipt is revoked and cannot be listed yet, or the issuer is not configured; `Retry-After: 60`; spec §6.6i)",
    },
  },
  {
    method: "get",
    path: "/v1/verifications/{id}/evidence-pack",
    id: "getVerificationEvidencePack",
    status: "implemented",
    summary:
      "A verification receipt's evidence pack (spec §6.6i; ADR-034 §4): `snapshot/` only for a session of approver or above, else listed as withheld",
    credential: "any",
    scope: "receipts:read",
    params: [pathParam("id")],
    ok: [
      [
        "200",
        "The pack: a ZIP whose `manifest.json` follows `EvidencePackManifest` and whose `manifest.jws` signs `levyrail.evidence_pack.v1` (ADR-034 §4.2)",
        undefined,
        {
          "Content-Type": { schema: { type: "string", const: "application/zip" } },
          "Content-Disposition": {
            schema: {
              type: "string",
              pattern: '^attachment; filename="levyrail-evidence-[A-Za-z0-9_-]{1,64}\\.zip"$',
            },
          },
          "Cache-Control": { schema: { type: "string", const: "no-store" } },
          "X-Content-Type-Options": { schema: { type: "string", const: "nosniff" } },
        },
      ],
    ],
    errors: {
      "404": "not_found (outside the receipt's visibility, spec §1.4)",
      "413": "pack_too_large (over 25 MiB; never built in part)",
      "503":
        "service_unavailable (a key that signed the receipt is revoked and cannot be listed yet, or the issuer is not configured; `Retry-After: 60`; spec §6.6i)",
    },
  },
  {
    method: "post",
    path: "/v1/actions/{id}/cancel",
    id: "cancelAction",
    status: "implemented",
    summary: "Cancel before the dispatch claim (agent key: own actions; human key)",
    credential: "any",
    scopes: ["actions:write", "approvals:decide"],
    params: [ACTION_ID],
    request: "CancelActionRequest",
    optionalBody: true,
    ok: [["200", "Cancelled, or already cancelled", "CancelActionResponse"]],
    errors: { "409": "too_late" },
  },
  {
    method: "post",
    path: "/v1/approvals/{action_id}/decision",
    id: "decideApproval",
    status: "implemented",
    summary: "Approve or reject the snapshot the approver was shown (human key)",
    credential: "human",
    scope: "approvals:decide",
    params: [pathParam("action_id")],
    request: "DecisionRequest",
    ok: [
      ["201", "Decision recorded", "DecisionResponse"],
      ["200", "Same decision already recorded", "DecisionResponse"],
    ],
    errors: { "409": "snapshot_mismatch, not_pending or action_expired" },
  },
  {
    method: "get",
    path: "/v1/actions",
    id: "listActions",
    status: "implemented",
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
    status: "implemented",
    summary: "Permission to execute: the one token of the action (spec §4.2)",
    credential: "agent",
    scope: "actions:write",
    params: [ACTION_ID],
    request: "ExecutionTokenRequest",
    optionalBody: true,
    killSwitch: true,
    idempotent: true,
    ok: [
      ["201", "Issued", "ExecutionTokenResponse"],
      ["200", "Replay: the same token", "ExecutionTokenResponse"],
    ],
    errors: {
      "409": "token_already_issued, action_not_executable, hold_expired or budget_blocked",
    },
  },
  {
    method: "post",
    path: "/v1/actions/{id}/result",
    id: "reportActionResult",
    status: "implemented",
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
    status: "implemented",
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
    status: "implemented",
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
    errors: { "404": "not_found (no budget in that currency)" },
  },
  {
    method: "get",
    path: "/v1/budget/open",
    id: "listOpenBudget",
    status: "implemented",
    summary:
      "The budget blocks in force and the held costs a person can settle, oldest first, paged (session, owner; spec §4.4a)",
    credential: "session",
    audience: "dashboard",
    query: "OpenBudgetQuery",
    forbiddenCodes: BUDGET_OPEN_403,
    ok: [["200", "What waits for an owner", "OpenBudget"]],
  },
  {
    method: "post",
    path: "/v1/budget/held/{operation_id}/settle",
    id: "settleHeldCost",
    status: "implemented",
    summary:
      "An owner says whether a held cost was charged; the same decision again is the stored answer (session, owner; spec §4.4a)",
    credential: "session",
    audience: "dashboard",
    params: [BUDGET_OPERATION_ID],
    request: "SettleHeldCostRequest",
    forbiddenCodes: BUDGET_DECIDE_403,
    ok: [["200", "The stored decision", "SettleHeldCostResponse"]],
    errors: {
      "404": "not_found (generic body: another org's operation or no such id)",
      "409":
        "cost_already_settled (another decision, a report or a release came first) or execution_open (the execution is open or has not started, or a generation call started less than an hour ago)",
    },
  },
  {
    method: "post",
    path: "/v1/budget/blocks/{block_id}/clear",
    id: "clearBudgetBlock",
    status: "implemented",
    summary:
      "An owner clears one block of a budget; the budget opens with the last one (session, owner; spec §4.4a)",
    credential: "session",
    audience: "dashboard",
    params: [BUDGET_BLOCK_ID],
    request: "ClearBudgetBlockRequest",
    forbiddenCodes: BUDGET_DECIDE_403,
    ok: [["200", "The stored clearing", "ClearBudgetBlockResponse"]],
    errors: { "404": "not_found (generic body: another org's block or no such id)" },
  },
  {
    method: "get",
    path: "/v1/policy",
    id: "getPolicy",
    status: "implemented",
    summary: "The active policy version, or none (spec §4.5)",
    credential: "any",
    scope: "actions:read",
    ok: [["200", "The active version", "PolicyVersion"]],
  },
  {
    method: "post",
    path: "/v1/policy/versions",
    id: "publishPolicy",
    status: "implemented",
    summary: "Publish a new policy version (human key; spec §4.5)",
    credential: "human",
    scope: "policies:write",
    request: "PublishPolicyRequest",
    ok: [["201", "Published", "PublishPolicyResponse"]],
    errors: { "422": "invalid_policy" },
  },
  // ADR-026 §2.5: the publish of a person that names the version it was made from. A new operation,
  // because `POST /v1/policy/versions` is frozen (spec §1.9); that route stays as it is.
  {
    method: "put",
    path: "/v1/policy",
    id: "putPolicy",
    status: "implemented",
    summary:
      "Publish a policy version only if the org is still at `if_version`, the version it was made from (person only; spec §4.5b)",
    credential: "human",
    scope: "policies:write",
    request: "PutPolicyRequest",
    forbiddenCodes:
      "wrong_principal_kind (an agent key holding actions:read), forbidden_scope, csrf_failed (with a cookie), insufficient_role (ADR-017 §2.2: below admin; required_role names it) or account_locked",
    ok: [["201", "Published", "PublishPolicyResponse"]],
    errors: {
      "409":
        "policy_version_conflict (the active version is not `if_version`; nothing was written and no version number was used; not retryable)",
      "422": "invalid_policy",
    },
  },
  {
    method: "post",
    path: "/v1/policy/preview",
    id: "previewPolicy",
    status: "implemented",
    summary:
      "What a draft policy would have decided for the org's recent actions; writes nothing (session; spec §4.5a)",
    credential: "session",
    audience: "dashboard",
    request: "PolicyPreviewRequest",
    ok: [["200", "The comparison", "PolicyPreviewResponse"]],
    errors: { "422": "invalid_policy (checked before anything is read)" },
  },
  {
    method: "get",
    path: "/v1/report",
    id: "getMonthlyReport",
    status: "implemented",
    summary:
      "The counts, the cost per currency and the rows of one calendar month, counted by the database in one snapshot (spec §4.9)",
    credential: "session",
    audience: "dashboard",
    query: "ReportQuery",
    ok: [["200", "The report", "MonthlyReport"]],
  },
  // ADR-027 §2.7: the month as a CSV file. Session only, `admin` or above, CSRF on the read (a read
  // with a record, as §6.1). Only GET: a HEAD is 405 with `Allow: GET`, nothing recorded.
  {
    method: "get",
    path: "/v1/report/export",
    id: "exportMonthlyReport",
    status: "implemented",
    summary:
      "The month's actions of the session's client as one CSV file, recorded before it is sent (session, admin; spec §4.12b)",
    credential: "session",
    audience: "dashboard",
    query: "ReportQuery",
    csrfOnRead: true,
    forbiddenCodes:
      "csrf_failed, wrong_principal_kind (an agent key), session_required (a person's key), insufficient_role (ADR-017 §2.2: below admin; required_role names it) or account_locked",
    ok: [
      [
        "200",
        "The file, in the body as `text/csv; charset=utf-8`: RFC 4180, UTF-8 with a byte order mark, every field quoted (spec §4.12b)",
        undefined,
        {
          "Content-Type": { schema: { type: "string", const: "text/csv; charset=utf-8" } },
          "Content-Disposition": {
            description: "A fixed name with no text from the org.",
            schema: {
              type: "string",
              pattern: '^attachment; filename="levyrail-actions-[0-9]{4}-(0[1-9]|1[0-2])\\.csv"$',
            },
          },
          "Cache-Control": { schema: { type: "string", const: "no-store" } },
          "X-Content-Type-Options": { schema: { type: "string", const: "nosniff" } },
        },
      ],
    ],
    errors: {
      "422":
        "export_too_large (more than 50 000 rows or 32 MiB; the problem has `rows`; nothing sent or recorded)",
      "429": "rate_limited (10 per org per hour), with `Retry-After`",
      "503": "service_unavailable (the rate limiter cannot be read; nothing recorded or sent)",
    },
  },
  {
    method: "get",
    path: "/v1/onboarding",
    id: "getOnboarding",
    status: "implemented",
    summary:
      "The first-run checklist: six steps, each read from the data of the session's org when asked, none stored (session; spec §4.17)",
    credential: "session",
    audience: "dashboard",
    forbiddenCodes:
      "wrong_principal_kind (an agent key), session_required (a person's key) or account_locked",
    ok: [["200", "The steps", "OnboardingResponse"]],
  },
  // ADR-017: the members of the session's org and their roles (spec §6.3b). Session only, and every
  // call asks for the CSRF token, the read too (it lists the org's people), as §6.3a.
  {
    method: "get",
    path: "/v1/members",
    id: "listMembers",
    status: "planned",
    summary:
      "The members of the session's org and the role of each; no e-mail address (session; spec §6.3b)",
    credential: "session",
    audience: "dashboard",
    csrfOnRead: true,
    forbiddenCodes: MEMBERS_403,
    ok: [["200", "The members", "MembersResponse"]],
  },
  {
    method: "put",
    path: "/v1/members/{user_id}/role",
    id: "setMemberRole",
    status: "planned",
    summary:
      "Set a member's role; an owner only, and never the last active owner's (session; spec §6.3b)",
    credential: "session",
    audience: "dashboard",
    params: [MEMBER_USER_ID],
    request: "SetMemberRoleRequest",
    forbiddenCodes: `${MEMBERS_403}, or insufficient_role (the caller is not an owner; required_role names it)`,
    ok: [
      ["200", "The member, with the role now held (the same role again changes nothing)", "Member"],
    ],
    errors: {
      "404": "not_found (generic body: another org's user, a user with no person, or no such id)",
      "409": "last_owner (no active owner would be left; nothing was written)",
    },
  },
  // ADR-016: each agent's verified rate over a window (spec §4.18). Session only, a read with no
  // CSRF; an agent can never read its own rate. Every agent of the session's org, in one answer.
  {
    method: "get",
    path: "/v1/agents/verified-rate",
    id: "getAgentVerifiedRates",
    status: "implemented",
    summary:
      "Each agent's verified rate over a window, with its counts; never a trust score (session; spec §4.18; ADR-016)",
    credential: "session",
    audience: "dashboard",
    query: "VerifiedRateQuery",
    forbiddenCodes:
      "wrong_principal_kind (an agent key), session_required (a person's key) or account_locked",
    ok: [["200", "Every agent of the session's org, by name", "VerifiedRateResponse"]],
  },
  // ADR-028 §2.6: outbound webhook endpoints and their deliveries (spec §4.19). An endpoint never
  // changes except `active`: no route edits or deletes one. Nothing here returns a body sent to a
  // receiver; the secret is in the create answer only.
  {
    method: "get",
    path: "/v1/webhooks/endpoints",
    id: "listWebhookEndpoints",
    status: "implemented",
    summary:
      "Every webhook endpoint of the session's org, newest first; the full URL for admin and owner only, never a secret (session; spec §4.19)",
    credential: "session",
    audience: "dashboard",
    csrfOnRead: true,
    forbiddenCodes: WEBHOOKS_403,
    ok: [["200", "The endpoints", "WebhookEndpointList"]],
  },
  {
    method: "post",
    path: "/v1/webhooks/endpoints",
    id: "createWebhookEndpoint",
    status: "implemented",
    summary:
      "Add a webhook endpoint; the answer holds its signing secret, this once (session, admin; spec §4.19)",
    credential: "session",
    audience: "dashboard",
    request: "CreateWebhookEndpointRequest",
    forbiddenCodes: WEBHOOKS_WRITE_403,
    ok: [["201", "The endpoint and its secret, shown this once", "CreatedWebhookEndpoint"]],
    errors: {
      "409":
        "too_many_endpoints (a sixth active endpoint or a 51st row of the org; nothing was written)",
    },
  },
  {
    method: "post",
    path: "/v1/webhooks/endpoints/{id}/state",
    id: "setWebhookEndpointState",
    status: "implemented",
    summary:
      "Switch a webhook endpoint on or off; nothing else of it changes (session, admin; spec §4.19)",
    credential: "session",
    audience: "dashboard",
    params: [WEBHOOK_ENDPOINT_ID],
    request: "SetWebhookEndpointStateRequest",
    forbiddenCodes: WEBHOOKS_WRITE_403,
    ok: [
      [
        "200",
        "The endpoint as it now is (the same state again changes nothing)",
        "WebhookEndpoint",
      ],
    ],
    errors: {
      "404": WEBHOOK_ENDPOINT_404,
      "409": "too_many_endpoints (switching on a sixth active endpoint; nothing was written)",
    },
  },
  {
    method: "post",
    path: "/v1/webhooks/endpoints/{id}/test",
    id: "testWebhookEndpoint",
    status: "implemented",
    summary:
      "Queue one `webhook.ping` delivery to this endpoint; the answer is the queued delivery, not the receiver's answer (session, admin; spec §4.19)",
    credential: "session",
    audience: "dashboard",
    params: [WEBHOOK_ENDPOINT_ID],
    forbiddenCodes: WEBHOOKS_WRITE_403,
    ok: [["202", "The queued delivery, `pending`", "WebhookDelivery"]],
    errors: {
      "404": WEBHOOK_ENDPOINT_404,
      "409": "endpoint_inactive (the endpoint is switched off; nothing was queued)",
      ...WEBHOOK_LIMITED,
    },
  },
  {
    method: "get",
    path: "/v1/webhooks/deliveries",
    id: "listWebhookDeliveries",
    status: "implemented",
    summary:
      "The current state of each delivery of the org, newest first, paged; no body, URL or secret (session; spec §4.19)",
    credential: "session",
    audience: "dashboard",
    query: "ListWebhookDeliveriesQuery",
    forbiddenCodes:
      "wrong_principal_kind (an agent key), session_required (a person's key) or account_locked",
    ok: [["200", "One page of deliveries", "WebhookDeliveryList"]],
    errors: { "404": "not_found (generic body: `endpoint_id` is another org's or no such id)" },
  },
  {
    method: "post",
    path: "/v1/webhooks/deliveries/{event_id}/resend",
    id: "resendWebhookDelivery",
    status: "implemented",
    summary:
      "Send a failed or unknown delivery again, with the same webhook-id; the only way an unknown one is sent again (session, admin; spec §4.19)",
    credential: "session",
    audience: "dashboard",
    params: [WEBHOOK_EVENT_ID],
    request: "ResendWebhookDeliveryRequest",
    forbiddenCodes: WEBHOOKS_WRITE_403,
    ok: [["202", "The delivery queued again, `pending` with `attempt` 0", "WebhookDelivery"]],
    errors: {
      "404": WEBHOOK_404,
      "409":
        "delivery_not_resendable (the delivery is not `failed` or `unknown`, or another resend came first; nothing was written)",
      ...WEBHOOK_LIMITED,
    },
  },
  {
    method: "get",
    path: "/v1/report/branding",
    id: "getReportBranding",
    status: "implemented",
    summary:
      "The org's report branding (name, logo, accent, footer), or null before it was saved (session; spec §4.12a)",
    credential: "session",
    audience: "dashboard",
    ok: [["200", "The branding", "ReportBrandingResponse"]],
  },
  {
    method: "put",
    path: "/v1/report/branding",
    id: "setReportBranding",
    status: "implemented",
    summary:
      "Replace the org's report branding, the whole object; recorded as an event (session, admin or above; spec §4.12a)",
    credential: "session",
    audience: "dashboard",
    request: "PutReportBrandingRequest",
    forbiddenCodes: ADMIN_WRITE_403,
    ok: [["200", "The stored branding", "ReportBranding"]],
  },
  {
    method: "get",
    path: "/v1/wallets/limits",
    id: "listWalletLimits",
    status: "implemented",
    summary:
      "The org's x402 wallets: their limits and what is held and spent today and this month (session; spec §4.14)",
    credential: "session",
    audience: "dashboard",
    ok: [["200", "The wallets", "WalletLimitList"]],
  },
  {
    method: "put",
    path: "/v1/wallets/limits",
    id: "setWalletLimit",
    status: "implemented",
    summary:
      "Set the limits of one wallet, the whole object, from the version named in `if_version` (`null` creates the row) (session, a person of the org; spec §4.14, ADR-009a)",
    credential: "session",
    audience: "dashboard",
    request: "SetWalletLimitRequest",
    ok: [
      ["201", "Created: the wallet had no row", "WalletLimit"],
      ["200", "Replaced", "WalletLimit"],
    ],
    errors: {
      "400":
        "validation_failed (a network or an asset outside the closed list is one, as is a missing or malformed `if_version`)",
      "409":
        "version_conflict: the wallet is not at `if_version` (another save came first, `null` for a wallet that has a row, or a version for one that has none); nothing was written (ADR-009a §2.2)",
    },
  },
  {
    method: "get",
    path: "/v1/kill-switch",
    id: "getKillSwitch",
    status: "implemented",
    summary: "Which kill switches apply to this org and its keys (spec §4.6)",
    credential: "any",
    scope: "actions:read",
    ok: [["200", "State", "KillSwitchStatus"]],
  },
  {
    method: "post",
    path: "/v1/kill-switch",
    id: "setKillSwitch",
    status: "implemented",
    summary: "Switch the org or one key off or on (human key; spec §4.6)",
    credential: "human",
    scope: "kill_switch:write",
    request: "SetKillSwitchRequest",
    ok: [
      ["201", "Recorded", "KillSwitchRecord"],
      ["200", "Nothing stored", "KillSwitchRecord"],
    ],
    retryAfterOptional: true,
    errors: {
      "404": "not_found (generic body: `api_key_id` unknown, or a key of another org)",
      "503":
        "kill_switch_busy (the switch was not changed: the lock did not come in time; send the request again; `Retry-After` when the route knows it)",
    },
  },
  {
    method: "get",
    path: "/v1/anomaly/alerts",
    id: "listAnomalyAlerts",
    status: "implemented",
    summary: "Anomaly alerts of the org, newest first, at most 100 (person only; spec §4.6a)",
    credential: "human",
    scope: "actions:read",
    ok: [["200", "Alerts", "AnomalyAlertList"]],
  },
  {
    method: "get",
    path: "/v1/anomaly/settings",
    id: "getAnomalySettings",
    status: "implemented",
    summary: "The effective anomaly settings, defaults applied (person only; spec §4.6a)",
    credential: "human",
    scope: "actions:read",
    ok: [["200", "Settings", "AnomalySettings"]],
  },
  {
    method: "put",
    path: "/v1/anomaly/settings",
    id: "setAnomalySettings",
    status: "implemented",
    summary: "Save the anomaly settings, the whole object (human key; spec §4.6a)",
    credential: "human",
    scope: "kill_switch:write",
    request: "SetAnomalySettingsRequest",
    ok: [["200", "The stored settings", "AnomalySettings"]],
  },
  {
    method: "get",
    path: "/v1/usage",
    id: "getUsage",
    status: "implemented",
    summary:
      "Actions and verifications counted today against the daily quota, and, for a person, the org's API keys against their limit (spec §6.5)",
    credential: "any",
    scope: "actions:read",
    forbiddenCodes: "forbidden_scope or account_locked",
    ok: [["200", "Counts", "UsageResponse"]],
  },
  {
    method: "post",
    path: "/v1/auth/magic-link",
    id: "requestMagicLink",
    status: "implemented",
    summary: "Ask for a sign-in link; the same answer for every address (spec §6.2)",
    credential: "none",
    audience: "dashboard",
    request: "MagicLinkRequest",
    ok: [["202", "Accepted", "MagicLinkResponse"]],
    errors: {
      "400": "validation_failed or turnstile_failed",
      "503": "service_unavailable (sign-in is not available now; Retry-After says when to try)",
    },
  },
  {
    method: "get",
    path: "/v1/auth/providers",
    id: "listAuthProviders",
    status: "implemented",
    summary: "The providers a person can sign in with here (ADR-011 §2.6)",
    credential: "none",
    audience: "dashboard",
    ok: [["200", "The providers", "AuthProvidersResponse"]],
  },
  {
    method: "post",
    path: "/v1/auth/oauth/{provider}/start",
    id: "startOAuthSignIn",
    status: "implemented",
    summary:
      "Start sign-in with a provider: an HTML form with the human check; redirects to the provider (ADR-011 §2.2, §2.6)",
    credential: "none",
    audience: "dashboard",
    params: [PROVIDER("`google` or `github` (`apple` after the debut); any other is 404.")],
    request: "OAuthStartForm",
    form: true,
    ok: [
      [
        "303",
        "To the provider's consent page; sets the binding cookie `__Host-levyrail_oauth`",
        undefined,
        LOCATION("The provider's authorization address."),
      ],
    ],
    errors: {
      "400": "validation_failed or turnstile_failed",
      "503": "service_unavailable (sign-in is not available now; Retry-After says when to try)",
    },
  },
  {
    method: "get",
    path: "/v1/auth/oauth/{provider}/callback",
    id: "completeOAuthSignIn",
    status: "implemented",
    summary:
      "Where the provider sends the browser back; every case is a 303, to the web's callback page with a one-time token in the fragment or to the sign-in page with an error code (ADR-011 §2.2)",
    credential: "none",
    audience: "dashboard",
    params: [PROVIDER("The provider of the flow.")],
    query: "OAuthCallbackQuery",
    ok: [
      [
        "303",
        "To `/auth/callback#token=…` or to `/sign-in?error=<code>`",
        undefined,
        LOCATION("The web's callback page, or its sign-in page with an error code."),
      ],
    ],
  },
  {
    method: "post",
    path: "/v1/connectors/oauth/{provider}/start",
    id: "startConnectorOAuth",
    status: "implemented",
    summary:
      "Start a read-only connect: stores the flow for this session's org and answers the provider's consent page (ADR-011 §2.5, §2.6)",
    credential: "session",
    audience: "dashboard",
    params: [PROVIDER("`notion` or `shopify`; any other is 404.")],
    request: "ConnectorOAuthStartRequest",
    optionalBody: true,
    ok: [["200", "The address to open", "ConnectorOAuthStartResponse"]],
    errors: {
      "409": "connector_exists (the org already has a live account of this provider: revoke first)",
      "503": "service_unavailable (connecting is not available now)",
    },
  },
  {
    method: "get",
    path: "/v1/connectors/oauth/{provider}/callback",
    id: "completeConnectorOAuth",
    status: "implemented",
    summary:
      "Where the provider sends the browser back; identified by the flow, never by a cookie of the session; every case is a 303 to the connectors page (ADR-011 §2.5)",
    credential: "none",
    audience: "dashboard",
    params: [PROVIDER("The provider of the flow.")],
    query: "OAuthCallbackQuery",
    ok: [
      [
        "303",
        "To `/connections?connected=<provider>` or `/connections?error=<code>`",
        undefined,
        LOCATION("The web's connectors page."),
      ],
    ],
  },
  // WooCommerce connect (ADR-011c §2; docs/connectors/woocommerce.md §5; spec §6.6f): the store
  // hands Levyrail a read key through its own authorize page. The routes exist when the switch
  // LEVYRAIL_WOOCOMMERCE_CONNECT is on (off by default until the live-store run is recorded).
  {
    method: "post",
    path: "/v1/connectors/woocommerce/start",
    id: "startWoocommerceConnect",
    status: "implemented",
    summary:
      "Start a WooCommerce connect: checks the store serves wc/v3, stores the flow for this session's org and answers the store's authorize page (ADR-011c §2)",
    credential: "session",
    audience: "dashboard",
    request: "WoocommerceConnectStartRequest",
    ok: [["200", "The store's authorize page, to open", "WoocommerceConnectStartResponse"]],
    errors: {
      "400": "validation_failed (the store is not a public https store name; detail names `store`)",
      "409": "connector_exists (the org already has a live account for this store: revoke first)",
      "422":
        "rest_unavailable (the store's /wp-json/ does not list wc/v3: turn on pretty permalinks)",
      "503": "service_unavailable (connecting is not available now)",
    },
  },
  {
    method: "post",
    path: "/v1/connectors/woocommerce/callback",
    id: "receiveWoocommerceKey",
    status: "implemented",
    summary:
      "Where the store's server posts the read key; single-use state, 4 KiB body cap, no tenant from the body; the key is held pending until the return route checks it (ADR-011c §2 items 2 and 5)",
    credential: "none",
    audience: "dashboard",
    request: "WoocommerceConnectCallback",
    ok: [["200", "Received (an empty object)", "WoocommerceConnectCallbackResponse"]],
    errors: {
      "400":
        "validation_failed (one answer for every refusal: unknown, used or expired state, another shape, a permission other than read)",
    },
  },
  {
    method: "get",
    path: "/v1/connectors/woocommerce/return",
    id: "completeWoocommerceConnect",
    status: "implemented",
    summary:
      "Where the store sends the browser back; bound by the cookie, checks the key reads and cannot write, then stores the account; every case is a 303 to the connectors page (ADR-011c §2 item 5)",
    credential: "none",
    audience: "dashboard",
    query: "WoocommerceConnectReturnQuery",
    ok: [
      [
        "303",
        "To `/connections?connected=woocommerce` or `/connections?error=<code>`",
        undefined,
        LOCATION("The web's connectors page."),
      ],
    ],
  },
  // Mailchimp connect (docs/connectors/mailchimp.md §5, D-m1 to D-m4; spec §6.6g): Mailchimp issues
  // no read-only key, so the person pastes a key that can write, says so, and names the audiences.
  // The route exists when the switch LEVYRAIL_MAILCHIMP_CONNECT is on (off by default).
  {
    method: "post",
    path: "/v1/connectors/mailchimp/connect",
    id: "connectMailchimp",
    status: "planned",
    summary:
      "Connect Mailchimp: takes the data center from the key's suffix only, makes one account read on <dc>.api.mailchimp.com, seals the key and stores the account with its audiences; the key is in no answer; exists only while LEVYRAIL_MAILCHIMP_CONNECT is on, else 404 (spec §6.6g)",
    credential: "session",
    audience: "dashboard",
    forbiddenCodes:
      "csrf_failed, wrong_principal_kind (an agent key), session_required (a person's key), insufficient_role (ADR-017 §2.2: below admin; required_role names it) or account_locked",
    request: "MailchimpConnectRequest",
    ok: [["201", "The account", "ConnectorAccount"]],
    errors: {
      "409": "connector_exists (the org already has a live Mailchimp account: revoke first)",
      "422":
        "credential_refused (Mailchimp refused the key, or its account read gave no account id; nothing is stored)",
      "429": "rate_limited (the bucket of POST /v1/connectors/accounts: ten per org per hour)",
      "503":
        "provider_unavailable (the account read timed out or Mailchimp answered 429 or 5xx; nothing is stored) or service_unavailable (connecting is not available now)",
    },
  },
  {
    method: "post",
    path: "/v1/auth/magic-link/verify",
    id: "verifyMagicLink",
    setsSession: true,
    status: "implemented",
    summary: "Exchange the token of the link for a session (spec §6.2)",
    credential: "none",
    audience: "dashboard",
    request: "VerifyRequest",
    ok: [
      [
        "200",
        "Signed in; cookies set",
        "VerifyResponse",
        {
          "Set-Cookie": {
            description:
              "The session cookie `__Host-levyrail_session` (HttpOnly, Secure, SameSite=Strict, 8 hours) and the second cookie of spec §6.2; one header for each.",
            schema: { type: "string" },
          },
        },
      ],
    ],
    errors: {
      "400": "invalid_token or validation_failed",
      "403": "account_locked",
    },
  },
  {
    method: "post",
    path: "/v1/auth/sign-in-code/verify",
    id: "verifySignInCode",
    setsSession: true,
    status: "implemented",
    summary:
      "Exchange the six-digit code of the sign-in e-mail for a session (spec §6.2; ADR-005b §2.2)",
    credential: "none",
    audience: "dashboard",
    request: "SignInCodeVerifyRequest",
    ok: [
      [
        "200",
        "Signed in; cookies set",
        "VerifyResponse",
        {
          "Set-Cookie": {
            description:
              "The session cookie `__Host-levyrail_session` (HttpOnly, Secure, SameSite=Strict, 8 hours) and the second cookie of spec §6.2; one header for each.",
            schema: { type: "string" },
          },
        },
      ],
    ],
    errors: {
      "400":
        "invalid_code (one answer for every refusal of a well-formed code) or validation_failed",
      "403": "account_locked",
    },
  },
  {
    method: "get",
    path: "/v1/session",
    id: "getSession",
    status: "implemented",
    summary: "The signed-in person and org (spec §6.3)",
    credential: "session",
    audience: "dashboard",
    ok: [["200", "Session", "SessionResponse"]],
  },
  {
    method: "delete",
    path: "/v1/session",
    id: "endSession",
    status: "implemented",
    summary: "Sign out; also for an ended session (spec §6.3)",
    credential: "session",
    audience: "dashboard",
    ok: [["204", "Signed out"]],
  },
  // ADR-005 §12: an agency chooses its client by switching the session (spec §6.3a). Session only:
  // an agent key is 403 wrong_principal_kind, a person's key 403 session_required (item 16).
  {
    method: "get",
    path: "/v1/clients",
    id: "listClients",
    status: "implemented",
    summary:
      "The clients of the account the session may switch to, and which one is the session's (spec §6.3a)",
    credential: "session",
    audience: "dashboard",
    // it lists tenants, so a read asks for the token too (ADR-005 §12 item 8)
    csrfOnRead: true,
    forbiddenCodes: clientRoute403("the account is locked"),
    ok: [["200", "The clients", "ClientList"]],
    errors: { "429": "rate_limited (per session and per IP)" },
  },
  {
    method: "post",
    path: "/v1/clients",
    id: "createClient",
    status: "implemented",
    summary:
      "Add a client to the account, provisioned as sign-up provisions one; it does not switch (spec §6.3a)",
    credential: "session",
    audience: "dashboard",
    request: "CreateClientRequest",
    idempotent: true,
    forbiddenCodes: `insufficient_role (below owner; required_role names it), not_account_holder (an owner who does not hold the account; nothing was written), ${clientRoute403("the account is locked; nothing is written")}`,
    ok: [
      ["201", "Created", "CreatedClient"],
      ["200", "Replay: the same body as the 201", "CreatedClient"],
    ],
    errors: {
      "409":
        "idempotency_key_mismatch or client_limit_reached (the account has LEVYRAIL_FREE_MAX_CLIENTS clients, the sample workspace counted; nothing was written)",
      "429": CLIENT_ROUTE_429,
    },
  },
  {
    method: "post",
    path: "/v1/session/client",
    id: "switchSessionClient",
    setsSession: true,
    status: "implemented",
    summary:
      "Replace the session with a new one bound to another client of the account; the new session keeps the old one's expiry (spec §6.3a)",
    credential: "session",
    audience: "dashboard",
    request: "SwitchClientRequest",
    forbiddenCodes: clientRoute403(
      "the session's or the chosen client's org is locked; nothing is written",
    ),
    ok: [
      [
        "200",
        "Switched: the new session, its CSRF token and cookies; the old session is revoked",
        "SwitchClientResponse",
        {
          "Set-Cookie": {
            description:
              "The cookies of the new session, as at sign-in (spec §6.2); one header for each.",
            schema: { type: "string" },
          },
        },
      ],
    ],
    errors: {
      "404":
        "not_found (the generic body of spec §1.4: another account's client, a client without a user of this person, or no such id)",
      "429": CLIENT_ROUTE_429,
    },
  },
  {
    method: "get",
    path: "/v1/api-keys",
    id: "listApiKeys",
    status: "implemented",
    summary: "The org's API keys, never a secret (spec §6.4)",
    credential: "session",
    audience: "dashboard",
    csrfOnRead: true,
    query: "ListApiKeysQuery",
    ok: [["200", "A page of keys", "ListApiKeysResponse"]],
  },
  {
    method: "post",
    path: "/v1/api-keys",
    id: "createApiKey",
    status: "implemented",
    summary: "Make an API key; the secret is shown once (spec §6.4)",
    credential: "session",
    audience: "dashboard",
    request: "CreateApiKeyRequest",
    ok: [["201", "Created, with the secret", "CreateApiKeyResponse"]],
    errors: { "409": "key_limit_reached" },
  },
  {
    method: "post",
    path: "/v1/api-keys/{id}/revoke",
    id: "revokeApiKey",
    status: "implemented",
    summary:
      "Revoke a key at once, and cancel the actions it proposed that have not started; already revoked is the same answer (spec §6.4)",
    credential: "session",
    audience: "dashboard",
    params: [ACTION_ID],
    ok: [["200", "The key, revoked", "ApiKeyV1"]],
  },
  {
    method: "get",
    path: "/v1/connectors/accounts",
    id: "listConnectorAccounts",
    status: "implemented",
    summary:
      "The org's connector accounts, live and revoked, newest first, never a secret (spec §6.6a; F1 §5b)",
    credential: "session",
    audience: "dashboard",
    ok: [["200", "The accounts", "ConnectorAccountList"]],
  },
  {
    method: "post",
    path: "/v1/connectors/accounts",
    id: "createConnectorAccount",
    status: "implemented",
    summary:
      "Check a pasted read-only key, seal it and store the account; the secret is in no answer (spec §6.6a; F1 §5b)",
    credential: "session",
    audience: "dashboard",
    request: "CreateConnectorAccountRequest",
    ok: [["201", "The account", "ConnectorAccount"]],
    errors: {
      "409": "connector_exists (the org already has a live account of this provider: revoke first)",
      "422":
        "credential_can_write (a secret key, a write scope, or no confirmation) or credential_refused (the provider answered 401 or 403)",
      "429": "rate_limited (ten per org per hour)",
      "503": "provider_unavailable (nothing was stored; try again)",
    },
  },
  {
    method: "delete",
    path: "/v1/connectors/accounts/{id}",
    id: "revokeConnectorAccount",
    status: "implemented",
    summary:
      "Revoke an account and delete its ciphertext; a revoked account answers the same row again. With withdraw_public_links=true (ADR-037 §2), also withdraw the org's public links that rest on it, in the same transaction; the revoke already needs admin, so the query adds no role (spec §6.6a; F1 §5b)",
    credential: "session",
    audience: "dashboard",
    params: [CONNECTOR_ACCOUNT_ID],
    query: "RevokeConnectorAccountQuery",
    ok: [["200", "The account, revoked", "RevokedConnectorAccount"]],
  },
  {
    method: "get",
    path: "/v1/connectors/accounts/{id}/public-links",
    id: "countConnectorAccountPublicLinks",
    status: "implemented",
    summary:
      "How many of the org's public links rest on this account now, shown before a revoke (session, admin; spec §6.6a; ADR-037 §2)",
    credential: "session",
    audience: "dashboard",
    params: [CONNECTOR_ACCOUNT_ID],
    ok: [["200", "The number", "ConnectorAccountPublicLinks"]],
  },
  {
    method: "post",
    path: "/v1/chat/links",
    id: "createChatLink",
    status: "implemented",
    summary:
      "A one-time code, valid 10 minutes, that the caller sends to Levyrail's bot to link a chat identity (spec §4.15; F2 §2)",
    credential: "session",
    audience: "dashboard",
    request: "CreateChatLinkRequest",
    ok: [["201", "The code, shown once", "ChatLink"]],
    errors: { "409": "too_many_open_codes (the caller already has three open codes)" },
  },
  {
    method: "get",
    path: "/v1/chat/identities",
    id: "listChatIdentities",
    status: "implemented",
    summary: "The caller's own chat identities, newest first, at most 20 (spec §4.15; F2 §2)",
    credential: "session",
    audience: "dashboard",
    ok: [["200", "The identities", "ChatIdentityList"]],
  },
  {
    method: "post",
    path: "/v1/chat/identities/{id}/confirm",
    id: "confirmChatIdentity",
    status: "implemented",
    summary: "Confirm a pending identity of the caller; it becomes live (spec §4.15; F2 §2)",
    credential: "session",
    audience: "dashboard",
    params: [CHAT_IDENTITY_ID],
    ok: [["200", "The identity, live", "ChatIdentity"]],
    errors: {
      "409":
        "identity_conflict (a live identity already holds this chat account, or the caller already has a live one of this provider)",
    },
  },
  {
    method: "delete",
    path: "/v1/chat/identities/{id}",
    id: "revokeChatIdentity",
    status: "implemented",
    summary:
      "Revoke an identity of the caller; a revoked identity answers the same body again (spec §4.15; F2 §2)",
    credential: "session",
    audience: "dashboard",
    params: [CHAT_IDENTITY_ID],
    ok: [["200", "The identity, revoked", "ChatIdentity"]],
  },
  // F2 §6: the org installs Levyrail's Slack app once, per workspace (spec §4.15). The start and
  // the callback are the connect button's pair (§6.6b); the routes exist only when Slack is wired.
  {
    method: "post",
    path: "/v1/chat/slack/install",
    id: "startSlackInstall",
    status: "implemented",
    summary:
      "Start installing Slack: stores the flow for this session's org and user and answers Slack's consent page (spec §4.15; F2 §6)",
    credential: "session",
    audience: "dashboard",
    forbiddenCodes: SLACK_INSTALL_403,
    ok: [["200", "The address to open", "SlackInstallStartResponse"]],
    errors: {
      "409": "slack_already_installed (the org already has a live installation: revoke it first)",
    },
  },
  {
    method: "get",
    path: "/v1/chat/slack/install/callback",
    id: "completeSlackInstall",
    status: "implemented",
    summary:
      "Where Slack sends the browser back; identified by the flow and its binding cookie, never by a cookie of the session; every case is a 303 to the notification settings (spec §4.15; F2 §6)",
    credential: "none",
    audience: "dashboard",
    query: "OAuthCallbackQuery",
    ok: [
      [
        "303",
        "To `/settings/notifications?slack=installed` or `/settings/notifications?error=<code>`, `<code>` one of `oauth_failed`, `provider_unavailable`, `slack_already_installed`, `slack_team_taken`, `account_locked` or `insufficient_role` (planned, ADR-017 §2.2)",
        undefined,
        LOCATION("The web's notification settings page."),
      ],
    ],
  },
  {
    method: "get",
    path: "/v1/chat/slack/installation",
    id: "getSlackInstallation",
    status: "implemented",
    summary: "The org's live Slack installation, or null (spec §4.15; F2 §6)",
    credential: "session",
    audience: "dashboard",
    // it names a workspace, so a read asks for the token too (spec §4.15)
    csrfOnRead: true,
    forbiddenCodes: SLACK_INSTALL_403,
    ok: [["200", "The installation, or null", "SlackInstallationRead"]],
  },
  {
    method: "delete",
    path: "/v1/chat/slack/installation",
    id: "revokeSlackInstallation",
    status: "implemented",
    summary:
      "Revoke the org's live Slack installation, its sealed token and the org's Slack identities of that workspace; a second call answers the same (spec §4.15; F2 §6)",
    credential: "session",
    audience: "dashboard",
    forbiddenCodes: SLACK_INSTALL_403,
    ok: [["200", "Revoked: the installation is null", "SlackInstallationRead"]],
  },
  {
    method: "get",
    path: "/v1/notifications/settings",
    id: "getNotificationSettings",
    status: "implemented",
    summary: "Whether approvals go to chat, their ceiling, and where alerts go (spec §4.15; F2 §5)",
    credential: "session",
    audience: "dashboard",
    ok: [["200", "The settings", "NotificationSettings"]],
  },
  {
    method: "put",
    path: "/v1/notifications/settings",
    id: "setNotificationSettings",
    status: "implemented",
    summary:
      "Replace the settings, the whole object; recorded as a settings event (session, a person of the org; spec §4.15; F2 §5)",
    credential: "session",
    audience: "dashboard",
    request: "PutNotificationSettingsRequest",
    ok: [["200", "The settings", "NotificationSettings"]],
    errors: {
      "400": "validation_failed (also a destination the org may not use, whatever the reason)",
    },
  },
  {
    method: "post",
    path: "/v1/notifications/email-checks",
    id: "createEmailCheck",
    status: "implemented",
    summary:
      "Send a link to an address so a person can confirm it receives alerts (spec §4.15; F2 §5)",
    credential: "session",
    audience: "dashboard",
    request: "CreateEmailCheckRequest",
    ok: [["202", "The link was sent", "EmailCheckAccepted"]],
    errors: {
      "409": "too_many_open_checks (the caller already has three open checks)",
      "429": "rate_limited (five per user per hour, twenty per org per day)",
    },
  },
  {
    method: "post",
    path: "/v1/notifications/email-checks/confirm",
    id: "confirmEmailCheck",
    status: "implemented",
    summary:
      "Confirm an address with the single-use token of its link, sent in the body; opening the link verifies nothing (spec §4.15; F2 §5)",
    credential: "session",
    audience: "dashboard",
    request: "ConfirmEmailCheckRequest",
    ok: [["200", "The address is verified", "EmailCheckResult"]],
  },
  {
    method: "post",
    path: "/v1/actions/{id}/publication",
    id: "setActionPublication",
    status: "implemented",
    summary: "Publish or withdraw the public receipt of a verified action (spec §6.6)",
    credential: "session",
    audience: "dashboard",
    params: [ACTION_ID],
    request: "PublicationRequest",
    forbiddenCodes: ADMIN_WRITE_403,
    ok: [["200", "Recorded", "PublicationResponse"]],
    errors: {
      "409":
        "not_publishable or sandbox_receipt_not_public (the action was proposed with a sandbox key, spec §4.16)",
    },
  },
  {
    method: "get",
    path: "/public/receipts/{public_id}",
    id: "getPublicReceipt",
    status: "implemented",
    summary: "The public receipt of a verified action; the same 404 for anything else (spec §6.6)",
    credential: "none",
    params: [pathParam("public_id", { type: "string" })],
    ok: [
      [
        "200",
        "The public receipt",
        "PublicReceiptV1",
        {
          "Cache-Control": {
            description: "`no-store` (spec §6.6).",
            schema: { type: "string", const: "no-store" },
          },
        },
      ],
    ],
  },
  // ADR-034 §3.2: the client's link. The token is read from the URL fragment by the page and sent in
  // a POST body only; a foreign, used, expired or voided token is the same generic 404.
  {
    method: "post",
    path: "/public/confirmations/view",
    id: "viewConfirmation",
    status: "implemented",
    summary:
      "What the client's link page shows: its own allowlist, never the payload, cost, policy, ids or the address (spec §6.6j; ADR-034 §3.2)",
    credential: "none",
    audience: "dashboard",
    request: "ConfirmationViewRequest",
    ok: [["200", "The receipt, as the link page shows it", "ConfirmationViewV1"]],
    errors: {
      "404":
        "not_found (generic: a foreign, used, expired or voided token, or a receipt with a newer version)",
      "429": "rate_limited (per IP)",
    },
  },
  {
    method: "post",
    path: "/public/confirmations/confirm",
    id: "confirmConfirmation",
    status: "implemented",
    summary:
      "Confirm as the client: records the confirmation and consumes the token in one transaction (spec §6.6j; ADR-034 §3.2)",
    credential: "none",
    audience: "dashboard",
    request: "ConfirmationConfirmRequest",
    ok: [["201", "Recorded; its JWS follows from the worker", "ConfirmationConfirmedV1"]],
    errors: {
      "404":
        "not_found (generic: a foreign, used, expired or voided token, or a receipt with a newer version)",
      "429": "rate_limited (per IP)",
    },
  },
  {
    method: "post",
    path: "/v1/verifications/{id}/publication",
    id: "setVerificationPublication",
    status: "implemented",
    summary:
      "Publish or withdraw the public page of a VERIFIED, signed verification that is not a re-check (spec §6.6k; ADR-032 §3.6a)",
    credential: "session",
    audience: "dashboard",
    params: [pathParam("id", undefined, "The verification_id.")],
    request: "VerificationPublicationRequest",
    forbiddenCodes: ADMIN_WRITE_403,
    ok: [["200", "Recorded", "VerificationPublicationResponse"]],
    errors: {
      "409":
        "not_publishable (not done, not VERIFIED, a re-check, not yet signed, its key revoked, or the org's content erased)",
    },
  },
  {
    method: "get",
    path: "/public/verifications/{public_id}",
    id: "getPublicVerification",
    status: "implemented",
    summary:
      "The public page of a published verification; the same 404 for anything else (spec §6.6k; ADR-032 §3.6a)",
    credential: "none",
    params: [pathParam("public_id", { type: "string" })],
    ok: [
      [
        "200",
        "The public verification",
        "PublicVerificationV1",
        {
          "Cache-Control": {
            description: "`no-store` (spec §6.6k).",
            schema: { type: "string", const: "no-store" },
          },
        },
      ],
    ],
  },
  {
    method: "get",
    path: "/public/receipts/{public_id}/evidence-pack",
    id: "getPublicEvidencePack",
    status: "implemented",
    summary:
      "The public evidence pack of a public action receipt, with the public files only (spec §6.6i; ADR-034 §4.1); the same 404 for anything else",
    credential: "none",
    params: [pathParam("public_id", { type: "string" })],
    ok: [
      [
        "200",
        "The pack: a ZIP whose `manifest.json` follows `EvidencePackManifest` and whose `manifest.jws` signs `levyrail.evidence_pack.v1` (ADR-034 §4.2)",
        undefined,
        {
          "Content-Type": { schema: { type: "string", const: "application/zip" } },
          "Content-Disposition": {
            schema: {
              type: "string",
              pattern: '^attachment; filename="levyrail-evidence-[A-Za-z0-9_-]{1,64}\\.zip"$',
            },
          },
          "Cache-Control": { schema: { type: "string", const: "no-store" } },
          "X-Content-Type-Options": { schema: { type: "string", const: "nosniff" } },
        },
      ],
    ],
    errors: {
      "404": "not_found (the same answer for anything that is not a public action receipt)",
      "413": "pack_too_large (over 25 MiB; never built in part)",
      "503":
        "service_unavailable (a key that signed the receipt is revoked and cannot be listed yet, or the issuer is not configured; `Retry-After: 60`; spec §6.6i)",
      "429": "rate_limited",
    },
  },
  {
    method: "get",
    path: "/public/metrics",
    id: "getPublicMetrics",
    status: "planned",
    summary:
      "The public numbers: the newest daily snapshot of four outcome counts, no rate (spec §6.6c; ADR-022 §2)",
    credential: "none",
    audience: "dashboard",
    ok: [
      [
        "200",
        "The newest snapshot; a field not measured yet is null",
        "PublicMetricsResponse",
        {
          "Cache-Control": {
            description:
              "`public, max-age=3600` when `as_of` is today (UTC), `public, max-age=60` for an older snapshot (spec §6.6c).",
            schema: { type: "string", enum: ["public, max-age=3600", "public, max-age=60"] },
          },
        },
      ],
    ],
    errors: { "503": "service_unavailable (no snapshot yet, or the read failed)" },
  },
  {
    method: "post",
    path: "/public/plan-reservations",
    id: "createPlanReservation",
    status: "planned",
    summary:
      "Reserve a place for a paid plan: not a payment; the same 202 for a new and a known address (spec §6.6c; ADR-022 §4)",
    credential: "none",
    audience: "dashboard",
    request: "PlanReservationRequest",
    ok: [
      [
        "202",
        "Accepted; nothing tells whether the address was already there",
        "PlanReservationAccepted",
      ],
    ],
    errors: {
      "400": "validation_failed or turnstile_failed",
      "429": "rate_limited (five per IP per hour, three per address per day)",
      "503":
        "service_unavailable (the human check is not configured, or the daily ceiling of attempts is reached)",
    },
  },
  {
    method: "get",
    path: "/.well-known/levyrail-receipt-keys.json",
    id: "getReceiptKeys",
    status: "implemented",
    summary:
      "The public keys that sign receipts (a JWKS), retired and revoked keys included (spec §6.6f; ADR-018 §5)",
    credential: "none",
    ok: [
      [
        "200",
        "The keys of this deployment's issuer",
        "ReceiptKeysResponse",
        {
          "Cache-Control": {
            description: "`public, max-age=300`, never `no-store` (spec §6.6f).",
            schema: { type: "string", const: "public, max-age=300" },
          },
        },
      ],
    ],
    errors: {
      "503":
        "service_unavailable (retryable), with `Cache-Control: no-store` and a constant `Retry-After` (this deployment cannot serve its keys now: no receipt issuer is configured, or a key cannot be listed as this document requires)",
    },
  },
  {
    method: "get",
    path: "/.well-known/levyrail-anchor-addresses.json",
    id: "getAnchorAddresses",
    status: "implemented",
    summary:
      "The addresses that anchor receipts on chain, each with its validity window (spec §6.6e; ADR-023 §5.4)",
    credential: "none",
    ok: [
      [
        "200",
        "Every anchor address of this deployment's issuer, old ones with their `until`",
        "AnchorAddressesResponse",
        {
          "Cache-Control": {
            description: "`public, max-age=300` (spec §6.6e).",
            schema: { type: "string", const: "public, max-age=300" },
          },
        },
      ],
    ],
    errors: {
      "503":
        "service_unavailable (retryable), with `Cache-Control: no-store` and a constant `Retry-After` (this deployment has no list of anchor addresses, or its list was refused at start: no list is guessed or trimmed)",
    },
  },
  // ADR-035 §6.1: the public roots, no credential; C2 serves them (PR 6). `{period}` is exactly
  // `YYYY-MM-DD`; the suffix (none, `.tst` or `.root`) is picked explicitly, so anything else,
  // `2026-12-24.tst.root` included, is the generic 404.
  {
    method: "get",
    path: "/public/anchors",
    id: "listPublicAnchors",
    status: "planned",
    summary:
      "The days' Merkle roots, newest first, each with its chain records and timestamp; no tenant data (spec §6.6e; ADR-035 §6.1)",
    credential: "none",
    query: "PublicAnchorsQuery",
    ok: [
      [
        "200",
        "Up to `limit` days before `before`, newest first",
        "PublicAnchorsResponse",
        {
          "Cache-Control": {
            description: "`public, max-age=300` (ADR-035 §6.1).",
            schema: { type: "string", const: "public, max-age=300" },
          },
        },
      ],
    ],
    errors: { "400": "validation_failed", "429": "rate_limited" },
  },
  {
    method: "get",
    path: "/public/anchors/{period}",
    id: "getPublicAnchor",
    status: "planned",
    summary: "One day's root, chain records and timestamp (spec §6.6e; ADR-035 §6.1)",
    credential: "none",
    params: [pathParam("period", { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" })],
    ok: [
      [
        "200",
        "The day",
        "PublicAnchorPeriod",
        {
          "Cache-Control": {
            description: "`public, max-age=300` (ADR-035 §6.1).",
            schema: { type: "string", const: "public, max-age=300" },
          },
        },
      ],
    ],
    errors: {
      "404": "not_found (a day with no batch, or a path that is not exactly a date)",
      "429": "rate_limited",
    },
  },
  {
    method: "get",
    path: "/public/anchors/{period}.tst",
    id: "getPublicAnchorTimestampToken",
    status: "planned",
    summary: "The day's stored RFC 3161 token, DER (spec §6.6e; ADR-035 §6.1)",
    credential: "none",
    params: [pathParam("period", { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" })],
    ok: [
      [
        "200",
        "The token's DER bytes; its SHA-256 is the day's `timestamp.token_sha256`",
        undefined,
        {
          "Content-Type": { schema: { type: "string", const: "application/octet-stream" } },
          "Content-Disposition": {
            schema: {
              type: "string",
              pattern: '^attachment; filename="[0-9]{4}-[0-9]{2}-[0-9]{2}\\.tst"$',
            },
          },
          "Cache-Control": { schema: { type: "string", const: "public, max-age=300" } },
          "X-Content-Type-Options": { schema: { type: "string", const: "nosniff" } },
        },
      ],
    ],
    errors: {
      "404":
        "not_found (until the day is stamped, a day with no batch, or a path that is not exactly a date)",
      "429": "rate_limited",
    },
  },
  {
    method: "get",
    path: "/public/anchors/{period}.root",
    id: "getPublicAnchorRoot",
    status: "planned",
    summary:
      "The day's Merkle root as 32 raw bytes, the file DSS takes beside the token (spec §6.6e; ADR-035 §6.1)",
    credential: "none",
    params: [pathParam("period", { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" })],
    ok: [
      [
        "200",
        "The 32 bytes of the day's `root`",
        undefined,
        {
          "Content-Type": { schema: { type: "string", const: "application/octet-stream" } },
          "Content-Disposition": {
            schema: {
              type: "string",
              pattern: '^attachment; filename="[0-9]{4}-[0-9]{2}-[0-9]{2}\\.root"$',
            },
          },
          "Cache-Control": { schema: { type: "string", const: "public, max-age=300" } },
          "X-Content-Type-Options": { schema: { type: "string", const: "nosniff" } },
        },
      ],
    ],
    errors: {
      "404": "not_found (a day with no batch, or a path that is not exactly a date)",
      "429": "rate_limited",
    },
  },
  {
    method: "get",
    path: "/openapi.json",
    id: "getOpenApi",
    status: "implemented",
    summary:
      "The public projection of this document: the operations that are live and meant for agents (spec §6.6h)",
    credential: "none",
    ok: [
      [
        "200",
        "This document without its `planned` and `internal` operations, its dashboard routes and the components only they used",
        "PublicOpenApiDocument",
        {
          "Cache-Control": {
            description: "`public, max-age=300` (spec §6.6h).",
            schema: { type: "string", const: "public, max-age=300" },
          },
        },
      ],
    ],
  },
];

/** The operations of DEFS, by path then method. */
export const v1Paths = (): Record<string, Record<string, unknown>> => {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const d of DEFS) (paths[d.path] ??= {})[d.method] = operation(d);
  return paths;
};
