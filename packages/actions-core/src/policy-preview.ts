import {
  type PolicyDecision,
  type PolicyInput,
  type PolicyResult,
  evaluatePolicy,
} from "./policy.js";
import {
  ACTION_SNAPSHOT_SCHEMA,
  ACTION_TYPE_PATTERN,
  type ActionTarget,
  type Estimate,
  checkedEstimate,
} from "./snapshot.js";

/**
 * What the policy is decided from, as stored (docs/debut/f5-sandbox-replay-spec.md §2). A generic
 * action is its `levyrail.action.v1` snapshot. A managed CMS snapshot holds no target and no
 * estimate: its target is the stored site's base URL and it has no per-publish fee. Its type is
 * the action's own: `cms.publish_post` when left out, `cms.unpublish_post` for the undo of a
 * publish, so a rule on either type matches only its own rows (ADR-020 §2.4).
 */
export type ManagedCmsType = "cms.publish_post" | "cms.unpublish_post";
export type PolicySubject =
  | { readonly kind: "generic"; readonly snapshot: unknown }
  | {
      readonly kind: "managed_cms";
      readonly site_base_url: string;
      readonly action_type?: ManagedCmsType;
    };

/**
 * The target a policy sees for a managed CMS action: the stored site's base URL, never a request
 * field. A base URL that does not parse gives `null`: every target condition is then read against
 * the caller.
 */
function siteTarget(baseUrl: string): ActionTarget | null {
  try {
    return { host: new URL(baseUrl).host, url: baseUrl };
  } catch {
    return null;
  }
}

/**
 * The one rebuild of a `PolicyInput`, used by both propose paths and by the preview so the two
 * cannot drift. `null` when the stored action cannot be read: never a guess. Pure.
 */
export function policyInputFor(subject: PolicySubject, now: Date): PolicyInput | null {
  if (subject.kind === "managed_cms") {
    return {
      action_type: subject.action_type ?? "cms.publish_post",
      estimate: { state: "not_applicable", note: "no_per_publish_fee" },
      target: siteTarget(subject.site_base_url),
      now,
    };
  }
  const s = subject.snapshot as
    | { schema?: unknown; action_type?: unknown; target?: unknown; estimate?: unknown }
    | null
    | undefined;
  if (typeof s !== "object" || s === null || s.schema !== ACTION_SNAPSHOT_SCHEMA) return null;
  if (typeof s.action_type !== "string" || !ACTION_TYPE_PATTERN.test(s.action_type)) return null;
  let target: ActionTarget | null = null;
  if (s.target !== null) {
    const t = s.target as { host?: unknown; url?: unknown } | undefined;
    if (typeof t !== "object" || typeof t.host !== "string" || typeof t.url !== "string")
      return null;
    target = { host: t.host, url: t.url };
  }
  let estimate: Estimate;
  try {
    estimate = checkedEstimate(s.estimate as Estimate);
  } catch {
    return null;
  }
  return { action_type: s.action_type, estimate, target, now };
}

/**
 * `evaluatePolicy` over `policyInputFor`. An action that cannot be read is `DENY`
 * `policy_unreadable` (ADR-008 §2.3); an org without a policy is `no_policy` whatever the action.
 */
export function evaluateStored(document: unknown, subject: PolicySubject, now: Date): PolicyResult {
  if (document === null) return evaluatePolicy(null, { now } as PolicyInput);
  const input = policyInputFor(subject, now);
  if (input === null) return { decision: "DENY", reason: "policy_unreadable", matched_rules: [] };
  return evaluatePolicy(document, input);
}

export interface PreviewAction {
  readonly action_id: string;
  readonly type: string;
  readonly created_at: Date;
  /** A sandbox action (ADR-014 §2.6); carried to the row unchanged. */
  readonly sandbox: boolean;
  /** What the active policy decided at the time, as recorded on the action. */
  readonly decision_then: PolicyDecision;
  readonly subject: PolicySubject;
}

export type DraftDecision = PolicyDecision | "unreadable";

export interface PreviewRow {
  readonly action_id: string;
  readonly type: string;
  readonly created_at: Date;
  readonly sandbox: boolean;
  readonly decision_then: PolicyDecision;
  readonly decision_draft: DraftDecision;
  readonly matched_rule_ids: readonly string[];
}

export interface PolicyPreview {
  readonly data: readonly PreviewRow[];
  /** Only the pairs with a count above 0, in a fixed order. */
  readonly totals: readonly {
    readonly then: PolicyDecision;
    readonly draft: DraftDecision;
    readonly count: number;
  }[];
  /** Rows the draft sends to a person minus rows the active policy did; may be negative. */
  readonly require_approval_net: number;
}

/** An undo: the managed CMS reverse type, or a snapshot with an `undo` (ADR-020 §2.4: never null). */
function isUndo(subject: PolicySubject): boolean {
  if (subject.kind === "managed_cms") return subject.action_type === "cms.unpublish_post";
  const s = subject.snapshot as { undo?: unknown } | null | undefined;
  return typeof s === "object" && s !== null && s.undo !== undefined;
}

const THEN: readonly PolicyDecision[] = ["ALLOW", "REQUIRE_APPROVAL", "DENY"];
const DRAFT: readonly DraftDecision[] = [...THEN, "unreadable"];

/**
 * What `document` (a draft) decides for stored actions, each at its own `created_at`
 * (f5 spec §2). The same function that decides a proposal, not a copy. Rows keep the order given;
 * an unreadable action is reported, never skipped. An undo always needs a person (ADR-020 §2.4), so
 * `ALLOW` is `REQUIRE_APPROVAL` for it, with the matched rules kept, as when it is proposed. Pure and total: writes and reads nothing.
 */
export function previewPolicy(document: unknown, actions: readonly PreviewAction[]): PolicyPreview {
  const data = actions.map((a): PreviewRow => {
    const result = evaluateStored(document, a.subject, a.created_at);
    const unreadable = result.reason === "policy_unreadable";
    return {
      action_id: a.action_id,
      type: a.type,
      created_at: a.created_at,
      sandbox: a.sandbox,
      decision_then: a.decision_then,
      decision_draft: unreadable
        ? "unreadable"
        : result.decision === "ALLOW" && isUndo(a.subject)
          ? "REQUIRE_APPROVAL"
          : result.decision,
      matched_rule_ids: unreadable ? [] : result.matched_rules,
    };
  });
  const count = (then: PolicyDecision, draft: DraftDecision): number =>
    data.filter((r) => r.decision_then === then && r.decision_draft === draft).length;
  const totals = THEN.flatMap((then) =>
    DRAFT.map((draft) => ({ then, draft, count: count(then, draft) })),
  ).filter((t) => t.count > 0);
  const approvals = (pick: (r: PreviewRow) => string): number =>
    data.filter((r) => pick(r) === "REQUIRE_APPROVAL").length;
  return {
    data,
    totals,
    require_approval_net: approvals((r) => r.decision_draft) - approvals((r) => r.decision_then),
  };
}
