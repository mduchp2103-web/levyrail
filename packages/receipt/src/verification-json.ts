import { VerificationV1 } from "@levyrail/contracts/api";
import type { VerificationRow } from "@levyrail/db";

/**
 * A verification as `GET /v1/verifications/{id}` answers it (ADR-032 §3.2–§3.8), without the owner's
 * `public` and `public_id` (ADR-034 §4.2), checked against its contract. Otherwise the same function as
 * the API's `verificationBody`, for the evidence pack; the test of `readVerificationPack` holds the pack's
 * bytes to the route's own answer without those two, until the route takes this one.
 */
export function verificationBody(
  v: VerificationRow,
  signature: { kid: string; jws: string } | null = null,
): VerificationV1 {
  const done = v.state === "done";
  return VerificationV1.parse({
    verification_id: v.id,
    state: v.state,
    type: v.type,
    provider: v.provider,
    account: v.accountId,
    object_id: v.objectId,
    since: v.since.toISOString(),
    since_by: "caller",
    tier: v.tier,
    verdict: v.verdict,
    code: v.code,
    failed: v.failed,
    counts: {},
    ...(v.code === "same_second_as_token" ? { hint: "send an earlier since" } : {}),
    matched_by: v.matchedBy,
    duplicate_of: v.duplicateOf,
    rechecks_of: v.rechecksOf,
    external: v.external ?? null,
    cost: { state: "known", amount_micros: "0" },
    // A decided record carries its signature once the signer has written it (§3.6) and says
    // "pending" until then; nothing is signed while it is read.
    signature: done ? (signature ?? "pending") : null,
    created_at: v.createdAt.toISOString(),
    decided_at: v.decidedAt === null ? null : v.decidedAt.toISOString(),
  });
}
