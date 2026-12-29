import { z } from "zod";
import { ConfirmationList, PublicConfirmation } from "./confirmations.js";
import { EmailIn, normalizeEmail } from "./email.js";
import { Hash, OutRfc3339, Uuid } from "./common.js";
import { PublicCostV1 } from "./cost.js";
import { ActionTypeName } from "./delegated.js";
import { MemberRole } from "./members.js";
import { PublicUnsignedReason, ReceiptSignatures, checkSigningFields } from "./signed-receipt.js";
import { ReceiptAnchors, checkAnchorFields } from "./receipt-anchor.js";

export { EmailIn, normalizeEmail };

/**
 * The public shapes of ADR-005 (docs/api-spec-v1.md §6): magic link, session, API keys, usage,
 * publication and the public receipt of a generic action. Behaviour is C2's; these are the bodies.
 *
 * Requests are strict and name no principal: org, user and key come from the credential (hard
 * rule 2). Answers are strict too, because the server checks its own output with them; the OpenAPI
 * document opens response objects so a client ignores fields it does not know (spec §1.5, §1.9).
 */

/** An answer shows it in its normal form. */
const EmailOut = z.string().refine((s) => normalizeEmail(s) === s, {
  message: "an address in its normal form: NFC, trimmed and lower case",
});

export const MagicLinkRequest = z
  // Any string: the human check decides, and answers `400 turnstile_failed` (an empty or a very
  // long token is refused without asking the provider); only a missing or non-string one is a
  // `400 validation_failed` (spec §6.2).
  .object({ email: EmailIn, turnstile_token: z.string() })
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

/**
 * `POST /v1/auth/sign-in-code/verify` (ADR-005b §2.2; `planned`): the six digits of the e-mail,
 * typed on the page that asked. A code of another form is `400 validation_failed`; every refusal
 * of a well-formed code (unknown address, none live, expired, used, wrong, voided, the day's budget
 * spent) is the one `400 invalid_code`. The answer is `VerifyResponse`, with the same cookies.
 */
export const SignInCodeVerifyRequest = z
  .object({ email: EmailIn, code: z.string().regex(/^[0-9]{6}$/) })
  .strict();
export type SignInCodeVerifyRequest = z.infer<typeof SignInCodeVerifyRequest>;

const SessionUser = z
  .object({ id: Uuid, display_name: z.string().nullable(), email: EmailOut })
  .strict();
const SessionOrg = z.object({ id: Uuid, name: z.string() }).strict();
/** Opaque; the server's value is an HMAC (ADR-005 §2.3). */
const CsrfToken = z.string().regex(/^[A-Za-z0-9_-]{16,256}$/);

export const VerifyResponse = z
  .object({ user: SessionUser, org: SessionOrg, csrf_token: CsrfToken, expires_at: OutRfc3339 })
  .strict();
export type VerifyResponse = z.infer<typeof VerifyResponse>;

/**
 * The session's user, with `role`: the user's role in the session's org, read on this request
 * (ADR-017 §2.1). Optional until the route sends it (spec §6.3b); the route's PR makes it required.
 */
const SessionMember = SessionUser.extend({ role: MemberRole.optional() }).strict();

export const SessionResponse = z
  .object({
    user: SessionMember,
    org: SessionOrg,
    expires_at: OutRfc3339,
    locked: z.boolean(),
    /**
     * Whether a second step made this session (ADR-041 §2.8, proposed; `planned`), and nothing
     * else of it. Absent until the route sends it.
     */
    second_step: z.boolean().optional(),
  })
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
  /**
   * ADR-005 §10: when a trial agent key stops working, 24 hours after `created_at`; `null` for
   * every other key. `planned`: absent until the route serves it.
   */
  expires_at: OutRfc3339.nullable().optional(),
};
const agentShape = {
  ...KeyCommon,
  kind: z.literal("agent"),
  agent_name: z.string(),
  scopes: z.array(z.enum(AGENT_SCOPES)),
  /** A sandbox key (ADR-014 §2.1): its actions are trial actions on a sandbox budget. Fixed at creation. */
  sandbox: z.boolean(),
};
const humanShape = {
  ...KeyCommon,
  kind: z.literal("human"),
  user: z.object({ id: Uuid, display_name: z.string().nullable() }).strict(),
  scopes: z.array(z.enum(HUMAN_SCOPES)),
};
const agentScopes = (k: { scopes: readonly string[] }) => scopesAre(AGENT_SCOPES, k.scopes);
/** ADR-005 §10: only an agent key expires (a sandbox one too, ADR-014), after it was made. */
const expiry = (k: {
  kind: string;
  sandbox?: boolean | undefined;
  created_at: string;
  expires_at?: string | null | undefined;
}) =>
  k.expires_at == null ||
  (k.kind === "agent" && Date.parse(k.expires_at) > Date.parse(k.created_at));
const expiryIssue = {
  message: "only a trial agent key expires, after it was made",
  path: ["expires_at"],
};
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
  z.object(agentShape).strict().refine(agentScopes, agentScopesIssue).refine(expiry, expiryIssue),
  z.object(humanShape).strict().refine(humanScopes, humanScopesIssue).refine(expiry, expiryIssue),
]);
export type ApiKeyV1 = z.infer<typeof ApiKeyV1>;

/** Or a human key with nothing else: scopes and the user come from the kind and the session. */
export const CreateApiKeyRequest = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("agent"),
      /** Found or created by name in the session's org. */
      agent_name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/),
      /**
       * A sandbox key (ADR-014 §2.1): agent keys only, set once, never changed. Only `true`;
       * absent is a real key.
       */
      sandbox: z.literal(true).optional(),
      /**
       * ADR-005 §10: a trial key, which stops working 24 hours after it is made (the server sets
       * `expires_at`). Agent keys only; a sandbox key may also be one (ADR-014). `false` or
       * absent is an ordinary key.
       */
      trial: z.boolean().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("human") }).strict(),
]);
export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequest>;

/** The key, once: 8 public characters (the prefix), then 43 base64url characters (32 bytes). */
const KeySecret = z
  .string()
  // (32 bytes end in a base64url character with 4 bits only: one of these 16)
  .regex(/^lr_(live|test)_[0-9a-z]{8}_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
/** (the pattern of `KeySecret` puts an underscore right after the 8 public characters) */
const ownSecret = (k: { prefix: string; key: string }) => k.key.startsWith(k.prefix);
const ownSecretIssue = { message: "the secret belongs to the key it came with", path: ["key"] };
/** `201`: the key as listed plus its secret, shown once. A new key is live. */
export const CreateApiKeyResponse = z.discriminatedUnion("kind", [
  z
    .object({ ...agentShape, revoked_at: z.null(), key: KeySecret })
    .strict()
    .refine(agentScopes, agentScopesIssue)
    .refine(expiry, expiryIssue)
    .refine(ownSecret, ownSecretIssue),
  z
    .object({ ...humanShape, revoked_at: z.null(), key: KeySecret })
    .strict()
    .refine(humanScopes, humanScopesIssue)
    .refine(expiry, expiryIssue)
    .refine(ownSecret, ownSecretIssue),
]);
export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponse>;

/** An opaque cursor: base64url, as the server writes it (spec §1.9). */
const Cursor = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);
/** `GET /v1/api-keys` query: plain digits from 1 to 100, and the cursor of the previous page. */
export const ListApiKeysQuery = z
  .object({
    limit: z
      .string()
      .regex(/^([1-9][0-9]?|100)$/)
      .optional(),
    cursor: Cursor.optional(),
  })
  .strict();
export type ListApiKeysQuery = z.infer<typeof ListApiKeysQuery>;
/** Revoked keys stay listed, so the list is paged like every list (spec §1.9). */
export const ListApiKeysResponse = z
  .object({ data: z.array(ApiKeyV1), next_cursor: Cursor.nullable() })
  .strict();
export type ListApiKeysResponse = z.infer<typeof ListApiKeysResponse>;

/** (`int()` already refuses a number beyond the safe integers) */
const Count = z.number().int().nonnegative();
const nextMidnight = (day: string): number => Date.parse(`${day}T00:00:00Z`) + 86_400_000;
/** Counts, not money (ADR-005 §2.10). `day` is a real UTC day and the count resets at its end. */
export const UsageResponse = z
  .object({
    // an open set (spec §1.9): `free` today, and a paid plan after the beta is not a new contract
    plan: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    day: z.iso.date(),
    actions: z
      .object({ limit: Count, used: Count, remaining: Count, resets_at: OutRfc3339 })
      .strict(),
    /** Verifications created today (ADR-032 §3.8). Absent only from an API older than ADR-032. */
    verifications: z
      .object({ limit: Count, used: Count, remaining: Count, resets_at: OutRfc3339 })
      .strict()
      .optional(),
    /**
     * The org's API keys against `LEVYRAIL_FREE_MAX_KEYS` (ADR-032 §3.8, spec §6.5): `limit` is that
     * variable, 1 to 1000 by config; `live` is the count the `409 key_limit_reached` check uses: the
     * org's unrevoked, unexpired keys (OAuth grants, ADR-011a §2.7, once they exist, counted by
     * both). It may exceed `limit` after the limit is lowered.
     * A person's view only: always absent for an agent key.
     */
    api_keys: z
      .object({ limit: Count.min(1), live: Count })
      .strict()
      .optional(),
  })
  .strict()
  .refine((u) => u.actions.remaining === Math.max(0, u.actions.limit - u.actions.used), {
    message: "remaining is what is left of the limit, and never below zero",
    path: ["actions", "remaining"],
  })
  .refine((u) => Date.parse(u.actions.resets_at) === nextMidnight(u.day), {
    message: "the count resets at the next UTC midnight",
    path: ["actions", "resets_at"],
  })
  .refine(
    (u) =>
      u.verifications === undefined ||
      u.verifications.remaining === Math.max(0, u.verifications.limit - u.verifications.used),
    {
      message: "remaining is what is left of the limit, and never below zero",
      path: ["verifications", "remaining"],
    },
  )
  .refine(
    (u) =>
      u.verifications === undefined ||
      Date.parse(u.verifications.resets_at) === nextMidnight(u.day),
    { message: "the count resets at the next UTC midnight", path: ["verifications", "resets_at"] },
  );
export type UsageResponse = z.infer<typeof UsageResponse>;

export const PublicationRequest = z.object({ public: z.boolean() }).strict();
export type PublicationRequest = z.infer<typeof PublicationRequest>;

/** 128 random bits in base64url: 22 characters, the last of which carries 2 bits only. */
export const PublicId = z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/);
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

/** A check name, as the database keeps it in `planned_checks` (docs/lev-013/spec.md §5a). */
const Label = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
/** The check label, exported so that the SDK's copy of it is tested against it (issue #1394). */
export const CheckLabel = Label;
const DnsLabel = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
/** Names that are not on the public internet, whatever their label. */
const LOCAL_TLDS: ReadonlySet<string> = new Set([
  "localhost",
  "local",
  "internal",
  "localdomain",
  "lan",
  "home",
  "corp",
  "intranet",
  "test",
  "invalid",
  "example",
]);
/** An IPv4 address that is not in a private, loopback, link-local, shared, documentation or reserved range. */
const isPublicIpv4 = (host: string): boolean => {
  const octets = host.split(".").map(Number);
  const [a = 0, b = 0, c = 0] = octets;
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
};
/**
 * The public host of the target (spec §6.6): a public IPv4 address in its one dotted-quad spelling,
 * or a name of at least two labels whose last label is not a number (a URL parser would read
 * `127.1`, `0x7f.0.0.1` or `2130706433` as an address) and not a local-only suffix. Anything else
 * is left out of the public receipt, never shown.
 */
const isPublicHost = (host: string): boolean => {
  if (/^[0-9.]+$/.test(host))
    return (
      /^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$/.test(host) &&
      host.split(".").every((o) => Number(o) <= 255) &&
      isPublicIpv4(host)
    );
  const last = host.slice(host.lastIndexOf(".") + 1);
  return !/^(0x[0-9a-f]*|[0-9]+)$/.test(last) && !LOCAL_TLDS.has(last);
};
/** Exported so that the SDK's copy of the rule is tested against it (issue #1394). */
export const PublicHost = z
  .string()
  .max(253, { abort: true })
  .regex(new RegExp(`^${DnsLabel}(\\.${DnsLabel})+$`))
  .refine(isPublicHost, {
    message: "a public host: a public address or a name that resolves there",
  });

/** A public `https` link, rebuilt from origin and path only (spec §6.6.1): no userinfo, query or fragment. */
const PublicLink = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .refine(
    (u) => {
      // zod runs this even after `z.url` failed; an unparseable value is that check's refusal.
      if (!URL.canParse(u)) return false;
      const url = new URL(u);
      return (
        url.username === "" &&
        url.password === "" &&
        url.search === "" &&
        url.hash === "" &&
        !u.includes("?") &&
        !u.includes("#") &&
        isPublicHost(url.hostname)
      );
    },
    { message: "an https link to a public host, with no userinfo, query or fragment" },
  );

const Status = z.string().regex(/^[A-Z_]{1,32}$/);
const CMS = "cms.publish_post";
/** The check of a read through the owner's read-only connector account (ADR-037). */
const CONNECTOR_CHECK = "connector_read";
/**
 * ADR-037 §4: the provider API hosts a connector receipt signs as `target.host`. They name the
 * provider, never the owner, so a public page shows them. Any other host (a shop's own) is
 * `host_private`: no target, no signature, no anchor on the page.
 */
export const PUBLIC_PROVIDER_HOSTS = [
  "api.mailchimp.com",
  "api.notion.com",
  "api.stripe.com",
  "api.webflow.com",
  "discord.com",
  "graph.microsoft.com",
  "searchconsole.googleapis.com",
  "slack.com",
] as const;
/**
 * Why a public page shows no signature: the private reasons (ADR-018 §7), plus `host_private`
 * (ADR-037 §4): signed, but the signed `target.host` is the owner's own, so the page shows none.
 */
export const PublicReceiptUnsignedReason = z.enum([
  ...PublicUnsignedReason.options,
  "host_private",
]);
/** The fields only a managed `cms.publish_post` receipt carries (spec §6.6.1). */
const CMS_FIELDS = ["authorization", "execution", "cost", "events"] as const;

/**
 * What anyone with the link may read about an action: an allowlist copied from the private
 * receipt, never the private receipt with fields deleted (spec §6.6). No tenant, user, agent or
 * key id, payload, policy, header or credential. A receipt that rests on no passing check is not
 * publishable (ADR-005 §2.11), so `checks` is never empty.
 *
 * A managed `cms.publish_post` action adds the allowed column of docs/lev-002/api-spec.md §4.3
 * (spec §6.6.1), as optional fields of this one schema so that the frozen document only grows:
 * they are present exactly on that type, and refused on any other. Even there: no `workflow_id`,
 * `site_id`, `draft_version`, snapshot content, approver name or id, HTTP status, raw response,
 * `operation_id` or `actor.id`, and a reason only of the system, never a person's text.
 */
export const PublicReceiptV1 = z
  .object({
    schema: z.literal("levyrail.public_receipt.v1"),
    action_id: Uuid,
    type: ActionTypeName,
    /** ADR-037 §3: a connector receipt only; the prefix of `type`, never read from the account. */
    provider: Label.optional(),
    snapshot: z
      .object({
        hash: Hash,
        schema: z.literal("levyrail.cms_publish.v1").optional(),
        title: z.string().min(1).max(500).optional(),
      })
      .strict(),
    /** Present only when the adapter names a public host. */
    target: z
      .object({
        host: PublicHost,
        post_id: z
          .string()
          .regex(/^\d{1,20}$/)
          .optional(),
        link: PublicLink.optional(),
      })
      .strict()
      .refine(
        (t) => t.link === undefined || !URL.canParse(t.link) || new URL(t.link).hostname === t.host,
        {
          message: "the link is on the target host",
          path: ["link"],
        },
      )
      .optional(),
    authorization: z
      .object({
        status: z.literal("AUTHORIZED"),
        approval: z
          .object({
            decision: z.literal("approve"),
            decided_at: OutRfc3339,
            approved_by: z.literal("client_approver"),
          })
          .strict()
          .nullable(),
      })
      .strict()
      .optional(),
    /**
     * A `cms.publish_post` receipt: all three. A connector receipt: `status` and `closed_at`, no
     * attempts (ADR-037 §3); the SDKs compare both with the signed payload.
     */
    execution: z
      .object({
        status: z.literal("SUCCEEDED").optional(),
        closed_at: OutRfc3339,
        attempts: z
          .array(
            z
              .object({
                started_at: OutRfc3339,
                outcome: z.enum(["succeeded", "failed", "unknown"]).nullable(),
              })
              .strict(),
          )
          .min(1)
          .max(100)
          .optional(),
      })
      .strict()
      .optional(),
    verification: z
      .object({
        status: z.literal("VERIFIED").optional(),
        /** ADR-037 §3: a connector receipt only. */
        evidence_level: z.literal("verified").optional(),
        checks: z
          .array(
            z
              .object({
                check: Label,
                result: z.literal("pass"),
                checked_at: OutRfc3339,
                url: PublicLink.optional(),
                content_match: z.boolean().optional(),
              })
              .strict(),
          )
          .min(1)
          .max(50),
      })
      .strict(),
    cost: PublicCostV1.optional(),
    events: z
      .array(
        z
          .object({
            seq: z.number().int().min(1),
            axis: z.enum(["authorization", "execution", "verification"]),
            from: Status,
            to: Status,
            actor: z.object({ kind: Label }).strict(),
            source: Label,
            reason: Label.nullable(),
            occurred_at: OutRfc3339,
          })
          .strict()
          .refine((e) => e.reason === null || e.actor.kind === "system", {
            message: "only a reason the system wrote is public",
            path: ["reason"],
          }),
      )
      .max(1000)
      .optional(),
    /**
     * The action's own signatures and, when there is none, why (ADR-018 §4, §7; spec §6.6d). A
     * public receipt is never a sandbox action's. `planned`: absent until signing runs.
     */
    signatures: ReceiptSignatures.optional(),
    unsigned_reason: PublicReceiptUnsignedReason.nullable().optional(),
    /**
     * Where each signature sits in a day's Merkle tree and that tree's record on chain (ADR-023
     * §4.1; spec §6.6e). `planned`: absent until production anchors on mainnet; only with
     * `signatures`.
     */
    anchors: ReceiptAnchors.optional(),
    /**
     * ADR-034 §3.2 (amended 25/12/2026): the receipt's confirmations, as
     * `GET /v1/actions/{id}/confirmations` lists them, since publishing shows them. A connector
     * receipt that does not show its host (`host_private` among them) lists each one's side, time
     * and state only: a confirmation's JWS holds a hash of the payload that names the owner's host.
     * `planned`: absent until the projection serves it.
     */
    confirmations: z.union([ConfirmationList, z.array(PublicConfirmation).max(1000)]).optional(),
    /**
     * ADR-020 §13 A6 (R4-4, F14-19): unsigned, read at each public read. `null`, or the time a
     * Levyrail undo of this action was verified (`VERIFIED` only, rule 6): the `occurred_at` of
     * the undo's event that recorded it. Nothing else of the undo: no id, person, reason or
     * target. The page shows the date, in UTC, as "29 Dec 2026". The signed receipt does not
     * change. `planned`: absent until the projection serves it.
     */
    undone: z.object({ at: OutRfc3339 }).strict().nullable().optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const cms = r.type === CMS;
    // ADR-037: a receipt whose public checks are all connector reads
    const connector = !cms && r.verification.checks.every((c) => c.check === CONNECTOR_CHECK);
    const fail = (path: (string | number)[], message: string) => {
      ctx.addIssue({ code: "custom", message, path });
    };
    checkSigningFields(r, fail);
    checkAnchorFields(r, fail);
    for (const f of CMS_FIELDS) {
      if (f === "execution" && connector) continue;
      if ((r[f] !== undefined) !== cms)
        fail([f], cms ? `a ${CMS} receipt has ${f}` : `only a ${CMS} receipt has ${f}`);
    }
    if (cms && (r.execution?.status === undefined || r.execution.attempts === undefined))
      fail(["execution"], `a ${CMS} receipt has its execution status and attempts`);
    if (
      connector &&
      r.execution !== undefined &&
      (r.execution.status === undefined || r.execution.attempts !== undefined)
    )
      fail(
        ["execution"],
        "a connector receipt shows its execution status and close time, no attempts",
      );
    if ((r.provider !== undefined) !== connector)
      fail(["provider"], "the provider is shown exactly on a connector receipt");
    else if (r.provider !== undefined && r.provider !== r.type.split(".")[0])
      fail(["provider"], "the provider is the prefix of the type");
    if ((r.verification.evidence_level !== undefined) !== connector)
      fail(
        ["verification", "evidence_level"],
        "the evidence level is shown exactly on a connector receipt",
      );
    if (
      connector &&
      r.target !== undefined &&
      !(PUBLIC_PROVIDER_HOSTS as readonly string[]).includes(r.target.host)
    )
      fail(["target", "host"], "a connector receipt shows only a provider's own host");
    // every connector adapter signs a target.host: a signature shown without its host would carry
    // a host the page does not show (a shop's own, ADR-037 §4) and read as payload_mismatch
    if (connector && (r.signatures?.length ?? 0) > 0 && r.target === undefined)
      fail(["target"], "a signed connector receipt shows its provider's host");
    if (r.confirmations !== undefined) {
      // a confirmation's JWS holds a hash of the payload, which names a connector's signed host: a
      // page that does not show that host lists state only (ADR-034 §3.2; host_private is one)
      const hidesHost = connector && r.target === undefined;
      if (Array.isArray(r.confirmations) !== hidesHost)
        fail(
          ["confirmations"],
          "a receipt that does not show its host lists state only, every other the whole list",
        );
      if (!Array.isArray(r.confirmations))
        r.confirmations.data.forEach((c, i) => {
          if (
            c.receipt_kind !== "action" ||
            c.receipt_id.toLowerCase() !== r.action_id.toLowerCase()
          )
            fail(["confirmations", "data", i], "a row confirms this action's receipt");
        });
    }
    if (r.unsigned_reason === "host_private") {
      if (!connector) fail(["unsigned_reason"], "host_private is a connector receipt's");
      if ((r.signatures?.length ?? 0) > 0 || r.anchors !== undefined || r.target !== undefined)
        fail(["unsigned_reason"], "host_private shows no signature, anchor or target");
    }
    if ((r.snapshot.schema !== undefined) !== cms)
      fail(["snapshot", "schema"], `the snapshot schema is shown exactly on a ${CMS} receipt`);
    if ((r.verification.status !== undefined) !== (cms || connector))
      fail(
        ["verification", "status"],
        `the verification status is shown exactly on a ${CMS} or a connector receipt`,
      );
    if (!cms) {
      if (r.snapshot.title !== undefined)
        fail(["snapshot", "title"], `only a ${CMS} receipt has a title`);
      if (r.target?.post_id !== undefined || r.target?.link !== undefined)
        fail(["target"], `only a ${CMS} receipt has a post id or a link`);
      r.verification.checks.forEach((c, i) => {
        if (c.url !== undefined || c.content_match !== undefined)
          fail(["verification", "checks", i], `only a ${CMS} receipt details its checks`);
      });
    }
  });
export type PublicReceiptV1 = z.infer<typeof PublicReceiptV1>;

/**
 * Sign-in with a provider and the read-only connect buttons (ADR-011 §2.6). The routes answer
 * `303` redirects; these are the bodies and queries around them. Who the user and the org are comes
 * from the flow the server stored, never from a body or a query (hard rule 2).
 */
const ProviderName = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);

/** `GET /v1/auth/providers`: the providers whose sign-in is configured. An open list. */
export const AuthProvidersResponse = z
  .object({
    providers: z
      .array(ProviderName)
      .max(8)
      .refine((p) => new Set(p).size === p.length, { message: "a provider is listed once" }),
  })
  .strict();
export type AuthProvidersResponse = z.infer<typeof AuthProvidersResponse>;

/**
 * The form of `POST /v1/auth/oauth/{provider}/start`: the human check's token, as for the magic
 * link (any string; the check answers `400 turnstile_failed`). Where to land after sign-in is not a
 * field: it is always the web's own callback page, so there is no open redirect.
 */
export const OAuthStartForm = z.object({ turnstile_token: z.string() }).strict();
export type OAuthStartForm = z.infer<typeof OAuthStartForm>;

/**
 * The query a provider sends back to a callback. Only `code`, `state` and `error` are read; a
 * provider's other parameters (Google's `scope`, Shopify's `hmac`, `shop`, `host`, `timestamp`)
 * pass through to the checks of the route. Every failure is the same `303` to the error page.
 */
export const OAuthCallbackQuery = z
  .object({
    code: z.string().min(1).max(2048).optional(),
    state: z.string().min(1).max(512).optional(),
    error: z.string().min(1).max(256).optional(),
  })
  .loose();
export type OAuthCallbackQuery = z.infer<typeof OAuthCallbackQuery>;

/** `POST /v1/connectors/oauth/{provider}/start`: `shop` for Shopify only, of the one form. */
export const ConnectorOAuthStartRequest = z
  .object({
    shop: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/)
      .optional(),
  })
  .strict();
export type ConnectorOAuthStartRequest = z.infer<typeof ConnectorOAuthStartRequest>;

/** The provider's consent page, for the dashboard to open. */
export const ConnectorOAuthStartResponse = z
  .object({ authorize_url: z.string().regex(/^https:\/\/[^\s]{1,2040}$/) })
  .strict();
export type ConnectorOAuthStartResponse = z.infer<typeof ConnectorOAuthStartResponse>;
