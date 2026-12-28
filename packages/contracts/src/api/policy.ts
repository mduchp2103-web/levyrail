import { z } from "zod";
import { Currency, Hash, NonNegativeMicros, OutRfc3339 } from "./common.js";

/**
 * The policy document and its versions (docs/api-spec-v1.md §4.5; ADR-008 §2.1–§2.3). The
 * document is public contract: a customer writes it, and the server parses the stored document
 * with this same schema, so a document that does not pass is `policy_unreadable` and fails
 * closed to DENY. An `ALLOW` rule decides without a person, so this schema refuses everything
 * that could make a rule broader than it reads: a missing `action_type`, a URL prefix that
 * normalises to something wider, an empty condition, a wildcard over a whole top-level domain.
 * Only the canonical size (64 KiB) is left to the server.
 */
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const Clock = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
/** An exact action type, or `<domain>.*` (ADR-008 §2.3). */
const ActionPattern = z.string().regex(/^[a-z][a-z0-9_]{0,31}\.([a-z][a-z0-9_]{0,63}|\*)$/);

const LABEL = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
/**
 * Lower case, exact or `*.suffix` on a label boundary. A wildcard needs two labels after `*.`:
 * `*.com` would allow every site under a top-level domain. (A public-suffix list is not applied:
 * `*.co.uk` still passes.)
 */
const HostPattern = z
  .string()
  .max(253)
  .regex(new RegExp(`^(\\*\\.${LABEL}\\.${LABEL}(\\.${LABEL})*|${LABEL}(\\.${LABEL})*)$`));

/**
 * `scheme://host[:port]/path` and nothing else. The server compares scheme, host and path of the
 * normalised URL, so any other part of a prefix would be thrown away and a prefix that reads
 * narrow would match broadly: userinfo (`good@evil`), a query, a fragment, a backslash, a `*`,
 * an empty host, `.` and `..` segments, the encodings of `.`, `/` and `\`, and an empty path
 * segment (`//`), which would need its own normalisation rule on both sides.
 */
// A percent sign only as `%` and two hex digits: parsers disagree on `%zz` or a bare `%`.
const SEGMENT = "(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9._~!$&'()+,;=:@-])";
// 1-65535, no leading zero: a port that can never match is a silent hole on a DENY rule.
const PORT =
  "(?::(?:6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[1-9][0-9]{0,3}))?";
const NO_DOT_SEGMENTS = "(?!.*/\\.{1,2}(/|$))";
const NO_ENCODED_DOT_OR_SLASH = "(?!.*%(2[eEfF]|5[cC]))";
const UrlPrefix = z
  .string()
  .max(2048)
  .regex(
    new RegExp(
      `^${NO_DOT_SEGMENTS}${NO_ENCODED_DOT_OR_SLASH}https?://${LABEL}(\\.${LABEL})*${PORT}(/${SEGMENT}+)*/?$`,
    ),
  );

/** Whether a value is a bound `BigInt` can read as the pattern means it: guards the window rule. */
const isMicros = (v: unknown): v is string => NonNegativeMicros.safeParse(v).success;

const EstimatedCost = z
  .object({
    currency: Currency,
    lte_micros: NonNegativeMicros.optional(),
    gte_micros: NonNegativeMicros.optional(),
  })
  .strict()
  // A condition that names no bound matches every amount in that currency: on an ALLOW rule it
  // reads as "small requests" and allows them all.
  .refine((c) => c.lte_micros !== undefined || c.gte_micros !== undefined, {
    message: "a cost condition names lte_micros or gte_micros",
  })
  // A window with gte above lte matches nothing: on a DENY rule that is a silent hole. The rule is
  // read only when both bounds are well formed: zod runs this refine even after a bound's own
  // pattern failed, and `BigInt` would throw there (W2-1), so the pattern's error stands alone.
  .refine(
    (c) =>
      c.gte_micros === undefined ||
      c.lte_micros === undefined ||
      !isMicros(c.gte_micros) ||
      !isMicros(c.lte_micros) ||
      BigInt(c.gte_micros) <= BigInt(c.lte_micros),
    { message: "gte_micros must not be above lte_micros", path: ["gte_micros"] },
  );

const Target = z
  .object({
    hosts: z.array(HostPattern).min(1).optional(),
    url_prefixes: z.array(UrlPrefix).min(1).optional(),
  })
  .strict()
  // `target: {}` reads as "restricted" and could be treated as absent, which matches anything.
  .refine((t) => t.hosts !== undefined || t.url_prefixes !== undefined, {
    message: "a target names hosts or url_prefixes",
  });

const TimeWindow = z
  .object({ days: z.array(z.enum(DAYS)).min(1), from: Clock, to: Clock })
  .strict()
  .refine((w) => new Set(w.days).size === w.days.length, {
    message: "days must be distinct",
    path: ["days"],
  })
  // Seven names and "distinct" together cap the list at seven days.
  // from === to has no defined meaning (empty or all day); a window that wraps midnight is fine.
  .refine((w) => w.from !== w.to, { message: "from and to must differ", path: ["to"] });

export const PolicyCondition = z
  .object({
    action_type: z.array(ActionPattern).min(1).optional(),
    estimated_cost: EstimatedCost.optional(),
    target: Target.optional(),
    time_utc: TimeWindow.optional(),
  })
  .strict();
export type PolicyCondition = z.infer<typeof PolicyCondition>;

export const PolicyRule = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    effect: z.enum(["ALLOW", "DENY", "REQUIRE_APPROVAL"]),
    when: PolicyCondition.optional(),
  })
  .strict()
  // ADR-008 §2.3: an ALLOW rule must name at least `action_type`; without it the rule would allow
  // every action with no approval.
  .refine((r) => r.effect !== "ALLOW" || (r.when?.action_type?.length ?? 0) > 0, {
    message: "an ALLOW rule must name action_type",
    path: ["when", "action_type"],
  });
export type PolicyRule = z.infer<typeof PolicyRule>;

/** `default` can never be `ALLOW` (ADR-008 §2.3). Rule ids are unique: a receipt cites them. */
export const PolicyDocument = z
  .object({
    schema: z.literal("levyrail.policy.v1"),
    default: z.enum(["REQUIRE_APPROVAL", "DENY"]),
    rules: z
      .array(PolicyRule)
      .max(100)
      .refine((rules) => new Set(rules.map((r) => r.id)).size === rules.length, {
        message: "rule ids must be unique",
      }),
  })
  .strict();
export type PolicyDocument = z.infer<typeof PolicyDocument>;

/** `GET /v1/policy`: the active version, or `{ version: null }` when the org has none. */
export const PolicyVersion = z.union([
  z.object({ version: z.null() }).strict(),
  z
    .object({
      version: z.number().int().min(1),
      document_hash: Hash,
      created_at: OutRfc3339,
      document: PolicyDocument,
    })
    .strict(),
]);
export type PolicyVersion = z.infer<typeof PolicyVersion>;

export const PublishPolicyRequest = z.object({ document: PolicyDocument }).strict();
export type PublishPolicyRequest = z.infer<typeof PublishPolicyRequest>;

/**
 * `PUT /v1/policy` (ADR-026 §2.5, spec §4.5b): publish only if the org's active version is still
 * `if_version`, the version the person saw; `null` means "the org has no policy". Both members are
 * required and the object is closed. The answer is `PublishPolicyResponse`; a mismatch is
 * `409 policy_version_conflict`.
 */
export const PutPolicyRequest = z
  .object({ if_version: z.number().int().min(1).nullable(), document: PolicyDocument })
  .strict();
export type PutPolicyRequest = z.infer<typeof PutPolicyRequest>;

export const PublishPolicyResponse = z
  .object({ version: z.number().int().min(1), document_hash: Hash, created_at: OutRfc3339 })
  .strict();
export type PublishPolicyResponse = z.infer<typeof PublishPolicyResponse>;
