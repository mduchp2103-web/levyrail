import { z } from "zod";
import { AtomicAmount } from "./api/x402.js";
import { NOT_UNDOABLE_REASONS, type NotUndoableReason } from "./api/undo.js";

export const PROBLEM_BASE = "https://levyrail.com/problems/";

/** Problem codes, their HTTP status and whether a retry may succeed. */
export const PROBLEMS = {
  validation_failed: { status: 400, title: "Request failed validation", retryable: false },
  // draft-ietf-httpapi-idempotency-key-header-08 §6: missing 400, reused 422, in flight 409.
  idempotency_key_missing: {
    status: 400,
    title: "Idempotency-Key header is missing",
    retryable: false,
  },
  idempotency_key_reused: {
    status: 422,
    title: "Idempotency-Key was used with a different request",
    retryable: false,
  },
  idempotency_key_in_flight: {
    status: 409,
    title: "A request with this Idempotency-Key is still being processed",
    retryable: true,
  },
  unknown_asset: { status: 422, title: "Unknown asset", retryable: false },
  quote_expired: { status: 409, title: "Quote has expired", retryable: false },
  quote_amount_mismatch: {
    status: 409,
    title: "Payment does not match the quote",
    retryable: false,
  },
  quote_already_bound: {
    status: 409,
    title: "Quote is already bound to a payment",
    retryable: false,
  },
  quote_not_found: { status: 404, title: "Quote not found", retryable: false },
  quote_snapshot_mismatch: { status: 409, title: "Quote facts no longer match", retryable: false },
  tax_quote_unavailable: { status: 503, title: "Tax quote unavailable", retryable: true },
  extension_version_unsupported: {
    status: 400,
    title: "Extension version not supported",
    retryable: false,
  },
  unauthorized: { status: 401, title: "Authentication required", retryable: false },
  forbidden_scope: { status: 403, title: "Credentials lack the required scope", retryable: false },
  // ADR-017 §2.2, spec §6.3b: the caller's role is below the route's minimum; the problem has
  // `required_role`. A 403 of the same kind as `forbidden_scope`. Not retryable: the role must change.
  insufficient_role: { status: 403, title: "Your role does not allow this", retryable: false },
  // ADR-017 §2.5, spec §6.3b: an owner who does not hold the account adds a client; nothing is written.
  not_account_holder: {
    status: 403,
    title: "Only the account's holder can do this",
    retryable: false,
  },
  rate_limited: { status: 429, title: "Too many requests", retryable: true },
  // ADR-005 §2.10, ADR-032 §3.8: the org's daily quota of actions, or of verifications, is used;
  // `Retry-After` says when it resets.
  quota_exceeded: { status: 429, title: "Daily quota used up", retryable: true },
  // Verify only (ADR-032 §3.2). Each is a 422 about the request: sending it again cannot succeed.
  type_not_verifiable: {
    status: 422,
    title: "Levyrail cannot verify this action type",
    retryable: false,
  },
  object_required: { status: 422, title: "This type needs object.id", retryable: false },
  object_mismatch: {
    status: 422,
    title: "object.id differs from the id in expected",
    retryable: false,
  },
  object_not_accepted: {
    status: 422,
    title: "This type finds its object by key: send no object.id",
    retryable: false,
  },
  invalid_since: {
    status: 422,
    title: "since must be at most 7 days back and at most 60 seconds ahead",
    retryable: false,
  },
  account_mismatch: {
    status: 422,
    title: "expected.account differs from account",
    retryable: false,
  },
  sandbox_not_verifiable: {
    status: 422,
    title: "A sandbox key cannot verify",
    retryable: false,
  },
  // Neutral and retryable: the request ran out of its time budget (docs/api-spec-v1.md §5.1).
  service_unavailable: { status: 503, title: "Service temporarily unavailable", retryable: true },
  not_found: { status: 404, title: "Not found", retryable: false },
  // Action control (docs/lev-002/api-spec.md §3).
  wrong_principal_kind: {
    status: 403,
    title: "This route needs another kind of key (agent or human)",
    retryable: false,
  },
  idempotency_key_mismatch: {
    status: 409,
    title: "Idempotency-Key was used with a different request",
    retryable: false,
  },
  no_draft_available: { status: 409, title: "The site has no free draft", retryable: false },
  draft_not_editable: {
    status: 409,
    title: "The target post is no longer a draft",
    retryable: false,
  },
  action_already_open: {
    status: 409,
    title: "Another open publish action targets this post",
    retryable: false,
  },
  policy_changed: {
    status: 409,
    title: "The organization's policy changed while the action was proposed: send it again",
    retryable: true,
  },
  snapshot_mismatch: {
    status: 409,
    title: "The decision was made on another version of the content",
    retryable: false,
  },
  not_pending: { status: 409, title: "The action is no longer pending", retryable: false },
  action_expired: { status: 409, title: "The approval offer has expired", retryable: false },
  too_late: { status: 409, title: "The action can no longer be cancelled", retryable: false },
  invalid_expiry: {
    status: 422,
    title: "expires_at must be in the future and at most 7 days ahead",
    retryable: false,
  },
  invalid_policy: {
    status: 422,
    title: "The policy document breaks the rules of a policy (ADR-008 §2.3)",
    retryable: false,
  },
  // A kill switch applies (ADR-008 §2.5): the problem carries `scope` and never a reason.
  kill_switch_active: {
    status: 403,
    title: "A kill switch applies: no new action or token can be requested",
    retryable: false,
  },
  kill_switch_busy: {
    status: 503,
    title: "The kill switch was not changed: its lock did not come in time; send the request again",
    retryable: true,
  },
  // Sign-in, sessions, keys and publication (ADR-005; api-spec §6.7).
  turnstile_failed: { status: 400, title: "The human check failed", retryable: false },
  invalid_token: {
    status: 400,
    title: "The sign-in link is invalid, expired or already used",
    retryable: false,
  },
  invalid_code: {
    status: 400,
    title: "The sign-in code is not valid",
    retryable: false,
  },
  ambiguous_credentials: {
    status: 400,
    title: "Send either a session cookie or an API key, not both",
    retryable: false,
  },
  csrf_failed: { status: 403, title: "Missing or wrong CSRF token", retryable: false },
  session_required: {
    status: 403,
    title: "This route needs a signed-in user, not an API key",
    retryable: false,
  },
  account_locked: { status: 403, title: "This account is locked", retryable: false },
  session_changed: {
    status: 409,
    title: "The session of this request is not the one the page shows",
    retryable: false,
  },
  key_limit_reached: {
    status: 409,
    title: "The organisation has reached its API key limit",
    retryable: false,
  },
  // ADR-005 §12 item 10: one more client than LEVYRAIL_FREE_MAX_CLIENTS; nothing is written.
  client_limit_reached: {
    status: 409,
    title: "The account has reached its client limit",
    retryable: false,
  },
  not_publishable: {
    status: 409,
    title: "This receipt cannot be made public",
    retryable: false,
  },
  // Delegated mode (api-spec §4.10).
  unknown_action_type: {
    status: 422,
    title: "No adapter is registered for this action type",
    retryable: false,
  },
  invalid_payload: {
    status: 422,
    title: "The payload breaks the canonical rules or the schema of its adapter",
    retryable: false,
  },
  budget_unavailable: {
    status: 422,
    title: "The organization has no budget for the currency of the estimate",
    retryable: false,
  },
  budget_exceeded: { status: 409, title: "The hold does not fit the budget", retryable: false },
  budget_blocked: { status: 409, title: "The budget is blocked", retryable: false },
  execution_mode_not_allowed: {
    status: 403,
    title: "This key may not ask for the managed execution mode",
    retryable: false,
  },
  token_already_issued: {
    status: 409,
    title: "The action already has its one execution token",
    retryable: false,
  },
  result_already_reported: {
    status: 409,
    title: "The action's one result has been reported",
    retryable: false,
  },
  action_not_executable: {
    status: 409,
    title: "The action is not in a state that allows an execution token",
    retryable: false,
  },
  hold_expired: { status: 409, title: "The budget hold of the action expired", retryable: false },
  not_unknown: {
    status: 409,
    title: "The action is not UNKNOWN, so there is nothing to resolve",
    retryable: false,
  },
  cms_unavailable: { status: 502, title: "The CMS could not be read", retryable: true },
  // ADR-004d §2.2: an owner settles a held cost.
  cost_already_settled: {
    status: 409,
    title: "The cost is settled already",
    retryable: false,
  },
  execution_open: {
    status: 409,
    title: "The execution is open or has not started, so its cost is not known yet",
    retryable: true,
  },
  // Connector accounts (docs/api-spec-v1.md §6.6a; docs/debut/f1-connectors-spec.md §5b).
  credential_can_write: {
    status: 422,
    title: "The key can write, or was not confirmed as read-only",
    retryable: false,
  },
  credential_refused: { status: 422, title: "The provider refused the key", retryable: false },
  connector_exists: {
    status: 409,
    title: "The organization already has a live account of this provider",
    retryable: false,
  },
  provider_unavailable: {
    status: 503,
    title: "The provider did not answer the check",
    retryable: true,
  },
  rest_unavailable: {
    status: 422,
    title: "The store does not serve the WooCommerce REST API (wc/v3 under /wp-json/)",
    retryable: false,
  },
  // Chat links and e-mail checks (docs/api-spec-v1.md §4.15; docs/debut/f2-chat-approval-spec.md §2, §5).
  too_many_open_codes: {
    status: 409,
    title: "The user already has three open link codes",
    retryable: false,
  },
  identity_conflict: {
    status: 409,
    title: "A live chat identity already holds this chat account or this user and provider",
    retryable: false,
  },
  too_many_open_checks: {
    status: 409,
    title: "The user already has three open e-mail checks",
    retryable: false,
  },
  // F2 §6 (spec §4.15): the org already has a live Slack installation; revoke it first.
  slack_already_installed: {
    status: 409,
    title: "The org already has a live Slack installation",
    retryable: false,
  },
  // x402 wallet limits (ADR-009 §2.7): refused at propose with the status of `budget_exceeded`;
  // nothing is written and no other wallet's or tenant's figure is shown.
  wallet_not_registered: {
    status: 409,
    title: "No person has set limits for this wallet",
    retryable: false,
  },
  wallet_recipient_not_allowed: {
    status: 409,
    title: "The recipient is not on this wallet's list",
    retryable: false,
  },
  wallet_limit_exceeded: {
    status: 409,
    title: "The payment does not fit this wallet's limit",
    retryable: false,
  },
  // ADR-009a §2.2: a wallet-limit save that was not made from the stored row (another save came
  // first). Nothing is written, and the problem holds no value of the stored row: reload and decide
  // again. Not retryable: the same body fails the same way.
  version_conflict: {
    status: 409,
    title: "This wallet's limits were changed since they were read",
    retryable: false,
  },
  // ADR-026 §2.5: a `PUT /v1/policy` whose `if_version` is not the org's active version (or `null`
  // for an org that has a policy, or a number for one that has none). Nothing is written and no
  // version number is used; the problem holds no value of the stored policy. Not retryable: the
  // same body fails the same way. Not `version_conflict` (a wallet title) nor `policy_changed`
  // (the retryable 409 of propose).
  policy_version_conflict: {
    status: 409,
    title: "The organization's policy changed since it was read",
    retryable: false,
  },
  // ADR-027 §2.7: the month is over 50 000 rows or 32 MiB; the problem has `rows`. Nothing is sent
  // or recorded. Not retryable: the same month fails the same way.
  export_too_large: {
    status: 422,
    title: "The month has too many actions for one export file",
    retryable: false,
  },
  // ADR-034 §4.1 (spec §6.6i): an evidence pack over 25 MiB, or over a limit of its list. It is never
  // built in part. Not retryable: the same receipt fails the same way.
  pack_too_large: {
    status: 413,
    title: "The evidence pack is larger than the limit",
    retryable: false,
  },
  // ADR-034 §3 (spec §6.6j): confirmations by agency and client.
  not_agency_member: {
    status: 403,
    title: "Only a member of the agency's own account may do this",
    retryable: false,
  },
  not_confirmable: {
    status: 409,
    title: "Only a verified, signed receipt can be confirmed",
    retryable: false,
  },
  already_confirmed: {
    status: 409,
    title: "The agency has already confirmed this receipt",
    retryable: false,
  },
  not_withdrawable: {
    status: 409,
    title: "There is no active agency confirmation with this id",
    retryable: false,
  },
  receipt_version_changed: {
    status: 409,
    title: "The receipt has a newer version than the one that was shown",
    retryable: false,
  },
  confirmation_email_unchecked: {
    status: 409,
    title: "The client's confirmation address is not checked yet",
    retryable: false,
  },
  confirmation_request_open: {
    status: 409,
    title: "A confirmation request for this receipt is still open",
    retryable: false,
  },
  // the code of the client's confirmation address; the sign-in code's is `invalid_code`
  code_invalid: {
    status: 409,
    title: "The code for the confirmation address is not valid",
    retryable: false,
  },
  // ADR-028 §2.6 (spec §4.19): outbound webhook endpoints. Nothing is written by any of them, and
  // none is retryable: the same request fails the same way until a person changes something.
  // a sixth active endpoint (created or switched on) or a 51st row of the org
  too_many_endpoints: {
    status: 409,
    title: "The organization has the most webhook endpoints it may have",
    retryable: false,
  },
  // a resend of a delivery whose current state is not `unknown` or `failed`
  delivery_not_resendable: {
    status: 409,
    title: "This delivery can only be sent again once it has failed or its outcome is unknown",
    retryable: false,
  },
  // a test of an endpoint that is switched off
  endpoint_inactive: {
    status: 409,
    title: "The webhook endpoint is switched off",
    retryable: false,
  },
  // Sandbox keys (ADR-014 §2.4, §2.6; docs/api-spec-v1.md §4.16): nothing is written.
  sandbox_type_unsupported: {
    status: 422,
    title: "A sandbox key may not propose this type of action",
    retryable: false,
  },
  sandbox_receipt_not_public: {
    status: 409,
    title: "The receipt of a sandbox action cannot be made public",
    retryable: false,
  },
  // Undo (ADR-020 §3.4; spec §4.1b).
  not_undoable: {
    status: 409,
    title: "This action cannot be undone",
    retryable: false,
  },
  undo_exists: { status: 409, title: "The action already has a live undo", retryable: false },
  target_busy: {
    status: 409,
    title: "Another action on the same target is still open",
    retryable: false,
  },
  internal: { status: 500, title: "Internal error", retryable: true },
} as const satisfies Record<string, { status: number; title: string; retryable: boolean }>;

export type ProblemCode = keyof typeof PROBLEMS;
export const PROBLEM_CODES = Object.keys(PROBLEMS) as ProblemCode[];

/** RFC 9457 problem details with Levyrail extension members. */
export const Problem = z
  .object({
    type: z.string().startsWith(PROBLEM_BASE),
    title: z.string(),
    status: z.number().int().min(400).max(599),
    detail: z.string().optional(),
    instance: z.string().optional(),
    code: z.enum(PROBLEM_CODES as [ProblemCode, ...ProblemCode[]]),
    retryable: z.boolean(),
    errors: z.array(z.object({ path: z.string(), message: z.string() }).strict()).optional(),
    remediation: z.string().optional(),
    /** Of a `kill_switch_active` only: which switch applies (api-spec §4.6). */
    scope: z.enum(["global", "org", "api_key"]).optional(),
    /** Of a `wallet_limit_exceeded` only: which limit the payment broke (ADR-009 §2.7). */
    limit: z.enum(["per_payment", "per_day", "per_month"]).optional(),
    /**
     * Of a `wallet_limit_exceeded` for `per_day` or `per_month`: how much of that limit pending
     * proposals hold, in atomic units of the asset (a decimal string, never a number).
     */
    held: AtomicAmount.optional(),
    /** Of an `export_too_large` only: the number of rows of the month (ADR-027 §2.7). */
    rows: z.number().int().nonnegative().optional(),
    /** Of an `insufficient_role` only: the least role the route needs (ADR-017 §2.2, spec §6.3b). */
    required_role: z.enum(["viewer", "approver", "admin", "owner"]).optional(),
    /** Of a `not_undoable` only, and always there: why the action cannot be undone (ADR-020 §3.4). */
    reason: z.enum(NOT_UNDOABLE_REASONS).optional(),
    /** Of a `receipt_version_changed` only, and always there: the version now (ADR-034 §3.2). */
    current_receipt_version: z.number().int().min(1).optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.limit !== undefined && p.code !== "wallet_limit_exceeded")
      ctx.addIssue({
        code: "custom",
        path: ["limit"],
        message: "limit is a member of a wallet_limit_exceeded only",
      });
    if (
      p.held !== undefined &&
      (p.code !== "wallet_limit_exceeded" || p.limit === "per_payment" || p.limit === undefined)
    )
      ctx.addIssue({
        code: "custom",
        path: ["held"],
        message: "held is a member of a wallet_limit_exceeded for per_day or per_month only",
      });
    if (p.scope !== undefined && p.code !== "kill_switch_active")
      ctx.addIssue({
        code: "custom",
        path: ["scope"],
        message: "scope is a member of a kill_switch_active only",
      });
    if (p.rows !== undefined && p.code !== "export_too_large")
      ctx.addIssue({
        code: "custom",
        path: ["rows"],
        message: "rows is a member of an export_too_large only",
      });
    if (p.required_role !== undefined && p.code !== "insufficient_role")
      ctx.addIssue({
        code: "custom",
        path: ["required_role"],
        message: "required_role is a member of an insufficient_role only",
      });
    if ((p.reason !== undefined) !== (p.code === "not_undoable"))
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "reason is a member of a not_undoable, and a not_undoable has one",
      });
    if ((p.current_receipt_version !== undefined) !== (p.code === "receipt_version_changed"))
      ctx.addIssue({
        code: "custom",
        path: ["current_receipt_version"],
        message:
          "current_receipt_version is a member of a receipt_version_changed, and it always has one",
      });
    const def = PROBLEMS[p.code];
    if (p.type !== PROBLEM_BASE + p.code)
      ctx.addIssue({ code: "custom", path: ["type"], message: "type must match code" });
    if (p.status !== def.status)
      ctx.addIssue({
        code: "custom",
        path: ["status"],
        message: `status must be ${String(def.status)}`,
      });
  });
export type Problem = z.infer<typeof Problem>;

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

export function problem(
  code: ProblemCode,
  extra: {
    detail?: string;
    instance?: string;
    errors?: { path: string; message: string }[];
    remediation?: string;
    scope?: "global" | "org" | "api_key";
    limit?: "per_payment" | "per_day" | "per_month";
    held?: string;
    rows?: number;
    required_role?: "viewer" | "approver" | "admin" | "owner";
    reason?: NotUndoableReason;
    current_receipt_version?: number;
  } = {},
): Problem {
  const def = PROBLEMS[code];
  return {
    type: PROBLEM_BASE + code,
    title: def.title,
    status: def.status,
    code,
    retryable: def.retryable,
    ...extra,
  };
}

/** Turns zod issues into a `validation_failed` problem. */
export function validationProblem(error: z.ZodError): Problem {
  return problem("validation_failed", {
    errors: error.issues.map((i) => ({
      path: `$${i.path.map((p) => (typeof p === "number" ? `[${String(p)}]` : `.${String(p)}`)).join("")}`,
      message: i.message,
    })),
  });
}
