import { z } from "zod";
import { AsciiId, OutMicros, OutRfc3339, Uuid } from "./common.js";
import { PublicId } from "./auth.js";
import { ActionTypeName } from "./delegated.js";

/**
 * Verify only (ADR-032, spec §4.20): `POST /v1/verifications` and `GET /v1/verifications/{id}`.
 * The caller acted with its own tools; Levyrail reads the source and answers a verdict. A
 * verification is its own record, never an action (§3.1). The tenant comes from the credential,
 * never from the body (rule 2): no field below names an org, a client, an agent or a user.
 */

/** The five verdicts (§3.3). Only `VERIFIED` is a pass. */
export const VERDICTS = ["VERIFIED", "MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"] as const;
export const Verdict = z.enum(VERDICTS);
export type Verdict = z.infer<typeof Verdict>;

/**
 * The closed verdict table of §3.3, by the judge's result and code. A code not listed is
 * `UNVERIFIABLE`; so is a `fail` or `unknown` whose code is not in its row.
 */
export const MISMATCH_CODES = [
  "title",
  "status",
  "text",
  "properties",
  "wrong_parent",
  "author",
  "amount",
  "currency",
] as const;
export const NOT_FOUND_CODES = [
  "item_not_found",
  "page_not_found",
  "reported_not_in_channel",
  "reported_not_in_payment",
] as const;
export const PENDING_CODES = ["pending", "not_published"] as const;
/** The port error that is `PENDING`; every other port error is `UNVERIFIABLE`. */
export const PENDING_PORT_ERRORS = ["provider_unavailable"] as const;

/** One planned read's outcome as the worker records it: a judge's result, or a port error. */
export type VerificationReadOutcome =
  | { readonly result: "pass"; readonly code?: null }
  | { readonly result: "fail" | "unknown"; readonly code: string }
  | { readonly port_error: string };

const has = (list: readonly string[], v: string): boolean => list.includes(v);

/**
 * The verdict of one verification from its reads, in plan order (§3.3). The first read that is not
 * a `pass` decides; no read at all is never `VERIFIED` (rule 6). `payload_gone` is a read that was
 * never judged (§3.5).
 */
export function verdictOf(reads: readonly VerificationReadOutcome[]): {
  verdict: Verdict;
  code: string | null;
} {
  if (reads.length === 0) return { verdict: "UNVERIFIABLE", code: "invalid_plan" };
  for (const r of reads) {
    if ("port_error" in r)
      return {
        verdict: has(PENDING_PORT_ERRORS, r.port_error) ? "PENDING" : "UNVERIFIABLE",
        code: r.port_error,
      };
    if (r.result === "pass") continue;
    const code = r.code;
    if (r.result === "fail" && has(MISMATCH_CODES, code)) return { verdict: "MISMATCH", code };
    if (r.result === "unknown" && has(NOT_FOUND_CODES, code)) return { verdict: "NOT_FOUND", code };
    if (r.result === "unknown" && has(PENDING_CODES, code)) return { verdict: "PENDING", code };
    return { verdict: "UNVERIFIABLE", code };
  }
  return { verdict: "VERIFIED", code: null };
}

/**
 * The verdict that is written (§3.3): `verdictOf`, except that a `full` verification whose last
 * read is still `PENDING` ends `UNVERIFIABLE`, with the code of that read. A `lite` `PENDING` is
 * final as it is.
 */
export function finalVerdictOf(
  reads: readonly VerificationReadOutcome[],
  tier: "lite" | "full",
): { verdict: Verdict; code: string | null } {
  const v = verdictOf(reads);
  return tier === "full" && v.verdict === "PENDING" ? { verdict: "UNVERIFIABLE", code: v.code } : v;
}

/** Where a call comes from (§3.2): set by the client libraries themselves (§5). A closed list. */
export const VERIFICATION_SOURCES = [
  "api",
  "mcp",
  "n8n",
  "sdk_ts",
  "sdk_python",
  "x402",
  "langchain",
  "openai_agents",
  "vercel_ai",
  "claude_agent_sdk",
  "other",
] as const;
export const VerificationSource = z.enum(VERIFICATION_SOURCES);

/** RFC 3339 in UTC with exactly three fraction digits, as `since` is signed (§3.2, §3.6). */
export const Since = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s, {
    message: "a real UTC time with three fraction digits",
  })
  .meta({
    description:
      "RFC 3339 UTC with exactly three fraction digits, e.g. 2026-12-23T09:00:00.000Z. At most 7 days before the server's clock and at most 60 seconds after it, else 422 invalid_since.",
  });

/** The caller's own ids (§3.2): stored and shown as the caller's, never used to find anything. */
export const VerificationExternal = z
  .object({
    source: VerificationSource.optional(),
    action_id: AsciiId.optional(),
    // W3C trace-id: 32 lower-case hex, never all zeros
    trace_id: z
      .string()
      .regex(/^(?!0{32}$)[0-9a-f]{32}$/)
      .optional(),
  })
  .strict();
export type VerificationExternal = z.infer<typeof VerificationExternal>;

/** The provider's id of the object, as the caller's tool reported it (§3.2). */
export const VerificationObject = z.object({ id: AsciiId }).strict();

const ExpectedPayload = z
  .custom<Record<string, unknown>>(
    (v) => typeof v === "object" && v !== null && !Array.isArray(v),
    "expected must be a JSON object",
  )
  .meta({ type: "object", additionalProperties: {} });

export const CreateVerificationRequest = z
  .object({
    /** An action type the registry lists as verifiable, else 422 type_not_verifiable. */
    type: ActionTypeName,
    /** One of the org's connector accounts for the type's provider; another org's is 404. */
    account: Uuid.optional(),
    /** The claimed end state, in the payload of the type's adapter; validated by its prepare. */
    expected: ExpectedPayload,
    object: VerificationObject.optional(),
    since: Since,
    tier: z.enum(["lite", "full"]).default("lite"),
    wait: z.enum(["sync", "async"]).default("sync"),
    external: VerificationExternal.optional(),
  })
  .strict();
export type CreateVerificationRequest = z.input<typeof CreateVerificationRequest>;

/** A signature once the signer has run (§3.6): the compact JWS and its key id. */
const VerificationSignature = z
  .object({
    kid: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
    jws: z.string().regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
  })
  .strict();

/** A count a judge already reports (§3.5): `properties_checked` and the like. No field values. */
const Counts = z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.number().int().nonnegative());

/**
 * A verification as `201`, `202`, `200` and `GET` answer it (§3.2–§3.8). `expected` is never
 * echoed: only the record's own fields, its verdict and its signature.
 */
export const VerificationV1 = z
  .object({
    verification_id: Uuid,
    state: z.enum(["reading", "done"]),
    type: ActionTypeName,
    provider: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
    account: Uuid.nullable(),
    object_id: AsciiId.nullable(),
    since: Since,
    since_by: z.literal("caller"),
    tier: z.enum(["lite", "full"]),
    verdict: Verdict.nullable(),
    code: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/)
      .nullable(),
    /** The code of the first check that failed, or null (§3.5). */
    failed: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/)
      .nullable(),
    counts: Counts,
    /** Only with `same_second_as_token` (§3.3). */
    hint: z.literal("send an earlier since").optional(),
    matched_by: z.enum(["reported", "search"]).nullable(),
    duplicate_of: Uuid.nullable(),
    rechecks_of: Uuid.nullable(),
    external: VerificationExternal.nullable(),
    /** Declared zero (§3.8, rule 7): never missing, never charged. */
    cost: z
      .object({
        state: z.literal("known"),
        amount_micros: OutMicros.refine((m) => m === "0", { message: "a declared zero" }),
      })
      .strict(),
    /** null while reading; "pending" once done until the signer runs; then the JWS (§3.6). */
    signature: z.union([z.literal("pending"), VerificationSignature]).nullable(),
    created_at: OutRfc3339,
    decided_at: OutRfc3339.nullable(),
    /**
     * The owner's read only (`GET /v1/verifications/{id}`, ADR-032 §3.6a): `true` and the public
     * id only while the public read answers that id, else `false` and `null`. Absent from every
     * answer of `POST /v1/verifications`, its `200` replay included. Both are present or both absent.
     */
    public: z.boolean().optional(),
    public_id: PublicId.nullable().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if ((v.public === undefined) !== (v.public_id === undefined))
      ctx.addIssue({
        code: "custom",
        path: ["public_id"],
        message: "public and public_id go together",
      });
    else if (v.public !== undefined && v.public !== (v.public_id !== null))
      ctx.addIssue({
        code: "custom",
        path: ["public_id"],
        message: "public_id is set exactly when public is true",
      });
  })
  .superRefine((v, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: "custom", path: [path], message });
    };
    if (v.state === "reading") {
      if (v.verdict !== null) issue("verdict", "no verdict while reading");
      if (v.code !== null) issue("code", "no code while reading");
      if (v.decided_at !== null) issue("decided_at", "not decided while reading");
      if (v.signature !== null) issue("signature", "nothing is signed while reading");
      if (v.matched_by !== null) issue("matched_by", "nothing is matched while reading");
    } else {
      if (v.verdict === null) issue("verdict", "a done verification has a verdict");
      if (v.decided_at === null) issue("decided_at", "a done verification has decided_at");
      if (v.signature === null) issue("signature", 'a done verification is "pending" or signed');
    }
    // the closed table of §3.3: a verdict's code is one of its row
    const code = v.code ?? "";
    switch (v.verdict) {
      case "VERIFIED":
        if (v.code !== null) issue("code", "VERIFIED has no code");
        // rule 6: a stored read passed, so the object was matched
        if (v.matched_by === null) issue("matched_by", "VERIFIED names how the object was matched");
        break;
      case "MISMATCH":
        if (!has(MISMATCH_CODES, code)) issue("code", "a MISMATCH code is one of MISMATCH_CODES");
        break;
      case "NOT_FOUND":
        if (!has(NOT_FOUND_CODES, code))
          issue("code", "a NOT_FOUND code is one of NOT_FOUND_CODES");
        break;
      case "PENDING":
        if (!has(PENDING_CODES, code) && !has(PENDING_PORT_ERRORS, code))
          issue("code", "a PENDING code is one of PENDING_CODES or PENDING_PORT_ERRORS");
        // §3.3: a full verification still PENDING after its last read ends UNVERIFIABLE
        if (v.tier === "full") issue("verdict", "a full verification never ends PENDING");
        break;
      case "UNVERIFIABLE":
        if (v.code === null) issue("code", "UNVERIFIABLE names its code");
        break;
      case null:
        break;
    }
    // `failed` is what the judge gives (§3.5): the failing check of a MISMATCH, and the age check,
    // which every judge reports as a failed check and §3.3 makes UNVERIFIABLE
    const failedAllowed = v.verdict === "MISMATCH" || v.code === "object_older_than_token";
    if (failedAllowed && v.failed !== v.code)
      issue("failed", "failed is the code of the failing check");
    if (!failedAllowed && v.failed !== null)
      issue("failed", "failed is set on a MISMATCH or an object_older_than_token only");
    if ((v.hint !== undefined) !== (v.code === "same_second_as_token"))
      issue("hint", "hint is set exactly with same_second_as_token");
    if (v.duplicate_of !== null && v.verdict !== "VERIFIED")
      issue("duplicate_of", "duplicate_of is set on a VERIFIED only");
  });
export type VerificationV1 = z.infer<typeof VerificationV1>;
