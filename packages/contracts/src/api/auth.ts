import { z } from "zod";
import { Hash, OutRfc3339, Uuid } from "./common.js";
import { ActionTypeName } from "./delegated.js";

/**
 * The public shapes of ADR-005 (docs/api-spec-v1.md §6): magic link, session, API keys, usage,
 * publication and the public receipt of a generic action. Behaviour is C2's; these are the bodies.
 *
 * Requests are strict and name no principal: org, user and key come from the credential (hard
 * rule 2). Answers are strict too, because the server checks its own output with them; the OpenAPI
 * document opens response objects so a client ignores fields it does not know (spec §1.5, §1.9).
 */

/** The address as the server keeps it (ADR-005 §2.1): trimmed, lower case, one `@`, 254 bytes. */
const normalizeEmail = (raw: string): string | null => {
  const email = raw.trim().toLowerCase();
  if (new TextEncoder().encode(email).length > 254) return null;
  // No whitespace, control or invisible format character anywhere.
  if (/[\s\p{Cc}\p{Cf}]/u.test(email)) return null;
  const at = email.indexOf("@");
  return at <= 0 || at !== email.lastIndexOf("@") || at === email.length - 1 ? null : email;
};
/** A request may send the address as typed; the server normalises it. */
const EmailIn = z.string().refine((s) => normalizeEmail(s) !== null, {
  message: "an address with one @, no blank or control character, at most 254 bytes",
});
/** An answer shows it in its normal form. */
const EmailOut = z.string().refine((s) => normalizeEmail(s) === s, {
  message: "an address in its normal form: trimmed and lower case",
});

export const MagicLinkRequest = z
  .object({ email: EmailIn, turnstile_token: z.string().min(1).max(2048) })
  .strict();
export type MagicLinkRequest = z.infer<typeof MagicLinkRequest>;
/** The same body whether the address is known, unknown or throttled (nothing reveals who asked). */
export const MagicLinkResponse = z.object({ status: z.literal("sent") }).strict();
export type MagicLinkResponse = z.infer<typeof MagicLinkResponse>;

/**
 * Any string: a malformed token is the one `400 invalid_token` answer, the same as an unknown,
 * expired or used one, so the body shape never tells them apart.
 */
export const VerifyRequest = z.object({ token: z.string() }).strict();
export type VerifyRequest = z.infer<typeof VerifyRequest>;

const SessionUser = z.object({ id: Uuid, display_name: z.string(), email: EmailOut }).strict();
const SessionOrg = z.object({ id: Uuid, name: z.string() }).strict();
/** Opaque; the server's value is an HMAC (ADR-005 §2.3). */
const CsrfToken = z.string().regex(/^[A-Za-z0-9_-]{16,256}$/);

export const VerifyResponse = z
  .object({ user: SessionUser, org: SessionOrg, csrf_token: CsrfToken, expires_at: OutRfc3339 })
  .strict();
export type VerifyResponse = z.infer<typeof VerifyResponse>;

export const SessionResponse = z
  .object({ user: SessionUser, org: SessionOrg, expires_at: OutRfc3339, locked: z.boolean() })
  .strict();
export type SessionResponse = z.infer<typeof SessionResponse>;

/** Scopes are fixed by the kind of key, never chosen (ADR-005 §2.9). */
const AGENT_SCOPES = ["actions:write", "actions:read", "receipts:read"] as const;
const HUMAN_SCOPES = [
  "actions:read",
  "receipts:read",
  "approvals:decide",
  "policies:write",
  "kill_switch:write",
] as const;
/** The same scopes, each once, in any order. */
const scopesAre = (expected: readonly string[], scopes: readonly string[]): boolean =>
  scopes.length === expected.length && expected.every((s) => scopes.includes(s));

/** `lr_live_` in production, `lr_test_` elsewhere, then 8 public characters. */
const KeyPrefix = z.string().regex(/^lr_(live|test)_[0-9a-z]{8}$/);
const KeyCommon = {
  id: Uuid,
  prefix: KeyPrefix,
  created_at: OutRfc3339,
  /** Null while the key is live. */
  revoked_at: OutRfc3339.nullable(),
};
const agentShape = {
  ...KeyCommon,
  kind: z.literal("agent"),
  agent_name: z.string(),
  scopes: z.array(z.enum(AGENT_SCOPES)),
};
const humanShape = {
  ...KeyCommon,
  kind: z.literal("human"),
  user: z.object({ id: Uuid, display_name: z.string() }).strict(),
  scopes: z.array(z.enum(HUMAN_SCOPES)),
};
const agentScopes = (k: { scopes: readonly string[] }) => scopesAre(AGENT_SCOPES, k.scopes);
const humanScopes = (k: { scopes: readonly string[] }) => scopesAre(HUMAN_SCOPES, k.scopes);
const agentScopesIssue = {
  message: "an agent key has exactly the agent scopes",
  path: ["scopes"],
};
const humanScopesIssue = {
  message: "a human key has exactly the human scopes",
  path: ["scopes"],
};
/** A key as it is listed: never a secret or a hash. */
export const ApiKeyV1 = z.discriminatedUnion("kind", [
  z.object(agentShape).strict().refine(agentScopes, agentScopesIssue),
  z.object(humanShape).strict().refine(humanScopes, humanScopesIssue),
]);
export type ApiKeyV1 = z.infer<typeof ApiKeyV1>;

/** Or a human key with nothing else: scopes and the user come from the kind and the session. */
export const CreateApiKeyRequest = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("agent"),
      /** Found or created by name in the session's org. */
      agent_name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/),
    })
    .strict(),
  z.object({ kind: z.literal("human") }).strict(),
]);
export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequest>;

/** The key, once: 8 public characters (the prefix), then 43 base64url characters (32 bytes). */
const KeySecret = z.string().regex(/^lr_(live|test)_[0-9a-z]{8}_[A-Za-z0-9_-]{43}$/);
/** (the pattern of `KeySecret` puts an underscore right after the 8 public characters) */
const ownSecret = (k: { prefix: string; key: string }) => k.key.startsWith(k.prefix);
const ownSecretIssue = { message: "the secret belongs to the key it came with", path: ["key"] };
/** `201`: the key as listed plus its secret, shown once. */
export const CreateApiKeyResponse = z.discriminatedUnion("kind", [
  z
    .object({ ...agentShape, key: KeySecret })
    .strict()
    .refine(agentScopes, agentScopesIssue)
    .refine(ownSecret, ownSecretIssue),
  z
    .object({ ...humanShape, key: KeySecret })
    .strict()
    .refine(humanScopes, humanScopesIssue)
    .refine(ownSecret, ownSecretIssue),
]);
export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponse>;

export const ListApiKeysResponse = z.object({ data: z.array(ApiKeyV1) }).strict();
export type ListApiKeysResponse = z.infer<typeof ListApiKeysResponse>;

/** (`int()` already refuses a number beyond the safe integers) */
const Count = z.number().int().nonnegative();
const nextMidnight = (day: string): number => Date.parse(`${day}T00:00:00Z`) + 86_400_000;
/** Counts, not money (ADR-005 §2.10). `day` is a real UTC day and the count resets at its end. */
export const UsageResponse = z
  .object({
    plan: z.literal("free"),
    day: z.iso.date(),
    actions: z
      .object({ limit: Count, used: Count, remaining: Count, resets_at: OutRfc3339 })
      .strict(),
  })
  .strict()
  .refine((u) => u.actions.remaining === Math.max(0, u.actions.limit - u.actions.used), {
    message: "remaining is what is left of the limit, and never below zero",
    path: ["actions", "remaining"],
  })
  .refine((u) => Date.parse(u.actions.resets_at) === nextMidnight(u.day), {
    message: "the count resets at the next UTC midnight",
    path: ["actions", "resets_at"],
  });
export type UsageResponse = z.infer<typeof UsageResponse>;

export const PublicationRequest = z.object({ public: z.boolean() }).strict();
export type PublicationRequest = z.infer<typeof PublicationRequest>;

/** 128 random bits in base64url: 22 characters, the last of which carries 2 bits only. */
const PublicId = z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/);
export const PublicationResponse = z
  .object({
    action_id: Uuid,
    public: z.boolean(),
    public_id: PublicId.nullable(),
    occurred_at: OutRfc3339,
  })
  .strict()
  .refine((p) => p.public === (p.public_id !== null), {
    message: "a public id exists exactly while the receipt is public",
    path: ["public_id"],
  });
export type PublicationResponse = z.infer<typeof PublicationResponse>;

const Label = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const DnsLabel = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
/** The public host of the target: a lower-case name (or IPv4 address), no port, scheme or path. */
const PublicHost = z
  .string()
  .max(253)
  .regex(new RegExp(`^${DnsLabel}(\\.${DnsLabel})*$`));

/**
 * What anyone with the link may read about a generic action: an allowlist copied from the private
 * receipt, never the private receipt with fields deleted (spec §6.6). No tenant, user, agent or
 * key id, payload, cost, policy, header or credential.
 */
export const PublicReceiptV1 = z
  .object({
    schema: z.literal("levyrail.public_receipt.v1"),
    action_id: Uuid,
    type: ActionTypeName,
    snapshot: z.object({ hash: Hash }).strict(),
    target: z.object({ host: PublicHost.optional() }).strict().optional(),
    verification: z
      .object({
        checks: z
          .array(
            z.object({ check: Label, result: z.literal("pass"), checked_at: OutRfc3339 }).strict(),
          )
          .max(50),
      })
      .strict(),
  })
  .strict();
export type PublicReceiptV1 = z.infer<typeof PublicReceiptV1>;
