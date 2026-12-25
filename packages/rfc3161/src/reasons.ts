/**
 * The closed reasons of ADR-035 §3.3 for an answer that is not stored. The order is the order of the
 * checks: the first check that fails gives the reason. Nothing but these strings (and, for
 * `tsa_refused`, the status code) leaves this module about a rejected answer.
 */
export const TSA_REJECT_REASONS = [
  "tsa_refused",
  "malformed_token",
  "imprint_mismatch",
  "nonce_mismatch",
  "policy_mismatch",
  "time_out_of_range",
  "no_signed_attributes",
  "bad_content_type",
  "weak_digest",
  "digest_mismatch",
  "signer_cert_mismatch",
  "bad_signature",
  "bad_eku",
  "untrusted_tsa",
] as const;

export type TsaRejectReason = (typeof TSA_REJECT_REASONS)[number];
