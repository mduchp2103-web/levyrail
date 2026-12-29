import { z } from "zod";
import { PublicId } from "./auth.js";
import { OutRfc3339, Uuid } from "./common.js";
import { ActionTypeName } from "./delegated.js";
import { Since } from "./verifications.js";

/**
 * Publishing a verification (ADR-032 §3.6a, spec §6.6k; each route's status is its row in spec
 * §2). The org and the user come from the session (rule 2): no field below names an org, a client, an agent, a user or a key.
 */

/** `POST /v1/verifications/{id}/publication`: closed, as the action's (spec §6.6). */
export const VerificationPublicationRequest = z.object({ public: z.boolean() }).strict();
export type VerificationPublicationRequest = z.infer<typeof VerificationPublicationRequest>;

/** The state that stands after the call (ADR-032 §3.6a): a public id exactly while public. */
export const VerificationPublicationResponse = z
  .object({
    verification_id: Uuid,
    public: z.boolean(),
    public_id: PublicId.nullable(),
    occurred_at: OutRfc3339,
  })
  .strict()
  .refine((p) => p.public === (p.public_id !== null), {
    message: "a public id exists exactly while the verification is public",
    path: ["public_id"],
  });
export type VerificationPublicationResponse = z.infer<typeof VerificationPublicationResponse>;

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * A host name as the page check shows it (ADR-038 §2.5): lower case, an IDN in its `xn--` form, at
 * least two labels, a top-level label that starts with a letter as in `PublicCheckUrl` (never an IP
 * literal, not even `1.2.3.0x7f`), at most 253 characters.
 */
const PublicHost = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);

/** One read, exactly as signed (ADR-032 §3.6): `check`, `result` and `checked_at`. */
const PublicVerificationCheck = z
  .object({
    check: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    result: z.enum(["pass", "fail", "unknown"]),
    checked_at: OutRfc3339,
  })
  .strict();

/**
 * `GET /public/verifications/{public_id}` (ADR-032 §3.6a): an allowlist copy, never the private
 * record with fields deleted. Only a `VERIFIED`, signed verification that is not a re-check is
 * ever public. No `external`, `expected`, object id, account or tenant id; no `anchors` (none
 * before January 2027), no `confirmations` and no pack in this version.
 */
export const PublicVerificationV1 = z
  .object({
    schema: z.literal("levyrail.public_verification.v1"),
    verification_id: Uuid,
    type: ActionTypeName,
    provider: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
    verdict: z.literal("VERIFIED"),
    since: Since,
    checks: z.array(PublicVerificationCheck).min(1),
    tier: z.enum(["lite", "full"]),
    /** Plain sha256 of `<provider>:<id>`: it binds the object, it does not hide it (§3.6). */
    object_sha256: Sha256Hex,
    /** The stored compact JWS, to check offline with `verifyVerificationReceipt`. */
    signature: z
      .object({
        kid: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
        jws: z.string().regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
      })
      .strict(),
    published_at: OutRfc3339,
    /**
     * ADR-038 §2.5: only for `web.page_contains`, the host of the checked address; not signed: the
     * signature covers a hash of the full address. Absent once the address is cleared.
     */
    host: PublicHost.optional(),
  })
  .strict()
  .refine((p) => p.host === undefined || p.type === "web.page_contains", {
    message: "only a page check shows a host",
    path: ["host"],
  });
export type PublicVerificationV1 = z.infer<typeof PublicVerificationV1>;
