// Receipt JSON (docs/lev-002/api-spec.md §4.1–§4.2). Money: bigint micro-units in, strings out.
import {
  type ActionReceipt,
  type CostLine,
  type CostTotal,
  type MoneyAmount,
  PUBLIC_URL_ERRORS,
  REST_READBACK_ERRORS,
} from "@levyrail/contracts";
import {
  actionEvents,
  actions,
  actionSnapshots,
  approvals,
  cmsPostTarget,
  type Db,
  jobs,
  publishAttempts,
  users,
  verificationResults,
} from "@levyrail/db";
import { and, asc, eq, inArray } from "drizzle-orm";

/** A cost line before serialisation: amounts are bigint micro-units, never `number`. */
export type CostLineInput = {
  readonly kind: "publish" | "generation";
  readonly operationId: string | null;
  readonly costStatus: CostLine["cost_status"];
  readonly amount:
    | {
        readonly state: "known";
        readonly micros: bigint;
        readonly basis: "provider_usage" | "provider_billing";
        readonly level?: string;
      }
    | { readonly state: "pending"; readonly reservedMicros?: bigint }
    | { readonly state: "not_applicable"; readonly note: string };
};

/** Lines and total of the cost axis (§4.2.3): one pending line makes the total pending. */
export function costSection(
  currency: string,
  input: readonly CostLineInput[],
): ActionReceipt["cost"] {
  const lines: CostLine[] = input.map((l) => {
    const a = l.amount;
    const amount: MoneyAmount =
      a.state === "known"
        ? {
            state: "known",
            amount_micros: a.micros.toString(),
            basis: a.basis,
            ...(a.level !== undefined ? { level: a.level } : {}),
          }
        : a.state === "pending"
          ? a.reservedMicros !== undefined
            ? { state: "pending", reserved_micros: a.reservedMicros.toString() }
            : { state: "pending" }
          : { state: "not_applicable", note: a.note };
    return { kind: l.kind, operation_id: l.operationId, cost_status: l.costStatus, amount };
  });
  let known = 0n;
  let pending = false;
  for (const l of input) {
    if (l.amount.state === "known") known += l.amount.micros;
    if (l.amount.state === "pending") pending = true;
  }
  const total: CostTotal = pending
    ? { state: "pending", known_micros: known.toString() }
    : { state: "known", amount_micros: known.toString() };
  return { currency, lines, total };
}

const iso = (d: Date) => d.toISOString();

const outcomes = new Set(["succeeded", "failed", "unknown"]);

// --- Verification evidence (Codex review of #128): an allowlist, never the stored JSON. ---------
type Item = ActionReceipt["verification"]["results"][number];
/** Own enumerable properties only, on a null-prototype copy (nothing inherited is ever read). */
const obj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (Object.assign(Object.create(null), Object.fromEntries(Object.entries(v))) as Record<
        string,
        unknown
      >)
    : {};
/** True for a real calendar date and time (years 0001–9999). */
const realDate = (y: number, mo: number, d: number, h: number, mi: number, se: number) => {
  const day = new Date(0);
  day.setUTCFullYear(y, mo - 1, d);
  return (
    y >= 1 &&
    day.getUTCFullYear() === y &&
    day.getUTCMonth() === mo - 1 &&
    day.getUTCDate() === d &&
    h <= 23 &&
    mi <= 59 &&
    se <= 59
  );
};
const int = (v: unknown) => (Number.isSafeInteger(v) ? (v as number) : null);
const hex64 = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : null);
/** The error codes the verifier writes, per check (apps/worker/src/verify); anything else is
 *  "unrecognised", even when it looks like a code (Codex review of #128 at ad0ede8). */
type RestError = (typeof REST_READBACK_ERRORS)[number];
type PublicError = (typeof PUBLIC_URL_ERRORS)[number];
const known = <C extends string>(codes: readonly C[], v: unknown): C | "unrecognised" | null =>
  v === null || v === undefined
    ? null
    : typeof v === "string" && (codes as readonly string[]).includes(v)
      ? (v as C)
      : "unrecognised";
const restCode = (v: unknown) => known<RestError>(REST_READBACK_ERRORS, v);
const publicCode = (v: unknown) => known<PublicError>(PUBLIC_URL_ERRORS, v);
/** Origin and path only, http(s) only, bounded; anything else → null. */
const url = (v: unknown) => {
  if (typeof v !== "string" || !URL.canParse(v)) return null;
  const u = new URL(v);
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const clean = `${u.protocol}//${u.host}${u.pathname}`;
  return clean.length <= 2048 ? clean : null;
};
/** RFC 3339 with a real calendar date, years 0001–9999; otherwise the fallback (row time). */
const time = (v: unknown, fallback: string) => {
  if (typeof v !== "string") return fallback;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(
    v,
  );
  if (m === null) return fallback;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (!realDate(y, mo, d, h, mi, se)) return fallback;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return fallback;
  const out = new Date(t).toISOString();
  return /^(?!0000)\d{4}-/.test(out) ? out : fallback; // after the offset, still 0001–9999
};
const status = (v: unknown) => {
  const n = int(v);
  return n !== null && n >= 100 && n <= 599 ? n : null;
};
/** WordPress `modified_gmt` (YYYY-MM-DDTHH:MM:SS, UTC) that is a real date and time. */
const wpTime = (v: unknown) => {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(v);
  if (m === null) return null;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return realDate(y, mo, d, h, mi, se) ? v : null;
};
const pattern = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : null);
const resultValue = (v: string) => (v === "pass" || v === "fail" ? v : "unknown");

/** One receipt item from a stored row: documented fields only, typed, bounded, sanitised. */
export function verificationItem(
  r: {
    id: string;
    check: string;
    result: string;
    evidence: unknown;
    /** The persisted classification (verification_results.address_class), never the JSON. */
    addressClass: string | null;
  },
  checkedAt: string,
): Item[] {
  const e = obj(r.evidence);
  const base = { result_id: r.id, result: resultValue(r.result), checked_at: checkedAt } as const;
  if (r.check === "rest_readback") {
    const c = obj(e.checks);
    const checks =
      typeof c.post_id === "boolean" &&
      typeof c.published === "boolean" &&
      typeof c.content === "boolean"
        ? { post_id: c.post_id, published: c.published, content: c.content }
        : null;
    return [
      {
        ...base,
        check: "rest_readback",
        evidence: {
          fetched_at: time(e.fetched_at, checkedAt),
          post_id: pattern(e.post_id, /^\d{1,20}$/),
          status: pattern(e.status, /^[a-z0-9_-]{1,32}$/),
          modified_gmt: wpTime(e.modified_gmt),
          content_hash: hex64(e.content_hash),
          expected_content_hash: hex64(e.expected_content_hash),
          checks,
          link: url(e.link),
          error: restCode(e.error),
        },
      },
    ];
  }
  if (r.check === "public_url") {
    const m = obj(e.markers);
    const pc = m.postid_class;
    const postidClass: boolean | "other" | null =
      typeof pc === "boolean" ? pc : pc === "other" ? "other" : null;
    const markers =
      postidClass !== null && typeof m.title === "boolean"
        ? { postid_class: postidClass, title: m.title }
        : null;
    // Filter first, then keep at most 5 hops in their order. A hop whose location is not a
    // http(s) URL stays, with location null: it is the hop that explains a blocked redirect.
    const redirects = (Array.isArray(e.redirects) ? e.redirects : [])
      .flatMap((x) => {
        const rr = obj(x);
        const st = status(rr.status);
        return st === null ? [] : [{ status: st, location: url(rr.location) }];
      })
      .slice(0, 5);
    const ac = r.addressClass;
    const bytes = int(e.body_bytes);
    return [
      {
        ...base,
        check: "public_url",
        evidence: {
          fetched_at: time(e.fetched_at, checkedAt),
          url: url(e.url),
          final_url: url(e.final_url),
          redirects,
          http_status: status(e.http_status),
          address_class: ac === "public" || ac === "dev_allowed" ? ac : null,
          body_bytes: bytes !== null && bytes >= 0 ? bytes : null,
          body_sha256: hex64(e.body_sha256),
          markers,
          error: publicCode(e.error),
        },
      },
    ];
  }
  return []; // an unknown check is never disclosed
}

/**
 * The receipt of an action the caller may see; the caller has checked ownership (§1.4) in the
 * same transaction. Cost lines: the publish line (no per-post fee) until LEV-004 adds model
 * operations.
 */
export async function buildReceipt(
  tx: Db,
  orgId: string,
  actionId: string,
  currency: string,
): Promise<ActionReceipt> {
  const [a] = await tx
    .select()
    .from(actions)
    .where(and(eq(actions.orgId, orgId), eq(actions.id, actionId)));
  if (a === undefined) throw new Error("action not found");
  // This is the CMS receipt; the route answers 404 for a generic action before calling it.
  const target = cmsPostTarget(a);
  if (target === null) throw new Error("action has no CMS target");
  const [snap] = await tx.select().from(actionSnapshots).where(eq(actionSnapshots.actionId, a.id));
  const [ap] = await tx
    .select({ p: approvals, name: users.displayName })
    .from(approvals)
    .innerJoin(users, eq(users.id, approvals.approverUserId))
    .where(eq(approvals.actionId, a.id));
  const attempts = await tx
    .select()
    .from(publishAttempts)
    .where(eq(publishAttempts.actionId, a.id))
    .orderBy(asc(publishAttempts.attemptNo));
  const events = await tx
    .select()
    .from(actionEvents)
    .where(eq(actionEvents.actionId, a.id))
    .orderBy(asc(actionEvents.seq));
  const openReconcile = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.actionId, a.id),
        eq(jobs.kind, "reconcile"),
        inArray(jobs.status, ["queued", "claimed"]),
      ),
    );
  // An attempt's outcome is the data of the execution event that left DISPATCHING (LEV-003 §2).
  const outcomeOf = new Map<number, "succeeded" | "failed" | "unknown">();
  for (const e of events) {
    const d = e.data as { attempt_no?: unknown; outcome?: unknown };
    if (
      e.axis === "execution" &&
      e.fromStatus === "DISPATCHING" &&
      typeof d.attempt_no === "number" &&
      typeof d.outcome === "string" &&
      outcomes.has(d.outcome)
    )
      outcomeOf.set(d.attempt_no, d.outcome as "succeeded" | "failed" | "unknown");
  }
  // Verification results: the rows cited by the latest verification event (LEV-003 §3), i.e.
  // the evidence behind the current verification status, rebuilt by verificationItem().
  const lastVerification = events.filter((e) => e.axis === "verification").at(-1);
  const cited = (lastVerification?.data as { results?: unknown } | undefined)?.results;
  // Only uuid-shaped ids reach the query (the trigger guarantees it; this keeps a bad row from
  // turning a read into a 500).
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const citedIds = Array.isArray(cited)
    ? cited.filter((x): x is string => typeof x === "string" && UUID.test(x))
    : [];
  const results =
    citedIds.length === 0
      ? []
      : await tx
          .select()
          .from(verificationResults)
          .where(
            and(
              eq(verificationResults.orgId, a.orgId),
              eq(verificationResults.actionId, a.id),
              inArray(verificationResults.id, citedIds),
            ),
          )
          .orderBy(asc(verificationResults.check), asc(verificationResults.id));
  const unknown = a.executionStatus === "UNKNOWN";
  return {
    schema: "levyrail.receipt.v1",
    action_id: a.id,
    workflow_id: target.workflowId,
    type: a.type,
    target: {
      site_id: target.siteId,
      post_id: target.postId,
      draft_version: target.draftVersion,
    },
    snapshot: { schema: a.snapshotSchema, hash: a.snapshotHash, content: snap?.content ?? null },
    authorization: {
      status: a.authorizationStatus,
      expires_at: iso(a.expiresAt),
      approval:
        ap === undefined
          ? null
          : {
              decision: ap.p.decision === "reject" ? "reject" : "approve",
              snapshot_hash: ap.p.snapshotHash,
              approver: { user_id: ap.p.approverUserId, display_name: ap.name },
              decided_at: iso(ap.p.decidedAt),
            },
    },
    execution: {
      status: a.executionStatus,
      closed_at: a.closedAt === null ? null : iso(a.closedAt),
      reconciliation_pending: unknown && openReconcile.length > 0,
      manual_check_required: unknown && openReconcile.length === 0,
      attempts: attempts.map((x) => ({
        attempt_no: x.attemptNo,
        started_at: iso(x.startedAt),
        outcome: outcomeOf.get(x.attemptNo) ?? null,
      })),
    },
    verification: {
      status: a.verificationStatus,
      results: results.flatMap((r) => verificationItem(r, iso(r.checkedAt))),
    },
    cost: costSection(currency, [
      {
        kind: "publish",
        operationId: null,
        costStatus: "NOT_APPLICABLE",
        amount: { state: "not_applicable", note: "no_per_publish_fee" },
      },
    ]),
    events: events.map((e) => ({
      seq: e.seq,
      axis: e.axis,
      from: e.fromStatus,
      to: e.toStatus,
      actor: { kind: e.actorKind, id: e.actorId },
      source: e.source,
      reason: e.reason,
      occurred_at: iso(e.occurredAt),
    })),
  };
}
