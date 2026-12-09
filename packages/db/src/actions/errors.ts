/** Failures the API maps to Problem Details (RFC 9457). */
export type ActionErrorCode =
  | "not_found"
  | "forbidden"
  | "idempotency_conflict"
  | "no_draft_available"
  | "draft_not_editable"
  | "snapshot_mismatch"
  | "not_pending"
  | "expired"
  | "too_late"
  /** A policy version was published during the proposal, twice in a row (retryable). */
  | "policy_changed"
  /** The org's daily action quota is used up (ADR-005 §2.10). */
  | "quota_exceeded"
  /** The delegated proposal (docs/api-spec-v1.md §4.1); nothing was written. */
  | "unknown_action_type"
  | "execution_mode_not_allowed"
  | "invalid_payload"
  | "budget_unavailable"
  | "budget_exceeded"
  | "budget_blocked"
  /** A sandbox key proposed a type it may not (ADR-014 §2.4); nothing was written. */
  | "sandbox_type_unsupported"
  /** An `x402.payment` proposal its wallet's limits refused (ADR-009 §2.7); nothing was written. */
  | "wallet_not_registered"
  | "wallet_recipient_not_allowed"
  | "wallet_limit_exceeded";

export class ActionError extends Error {
  override readonly name = "ActionError";
  constructor(
    readonly code: ActionErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** The refusal of a type a sandbox key may not propose (ADR-014 §2.4). */
export const sandboxTypeUnsupported = (): ActionError =>
  new ActionError(
    "sandbox_type_unsupported",
    "a sandbox key proposes http.request and custom.* only",
  );
