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
  ActionReceiptV1,
  ActionStatusV1,
  type CostLineV1,
  PublicHost,
  type CostV1,
  type MoneyAmountV1,
} from "@levyrail/contracts/api";
import {
  actionEvents,
  actions,
  actionSnapshots,
  approvals,
  cmsPostTarget,
  costEntries,
  contentErasedAt,
  costReservations,
  ERASED_TEXT,
  type Db,
  executionReports,
  executionTokens,
  jobs,
  modelOperations,
  policies,
  priceVersions,
  publishAttempts,
  readVatReceipt,
  receiptTargetHost,
  type UndoLink,
  users,
  verificationResults,
} from "@levyrail/db";
import { type Rational, ZERO, add, rational, roundToScale } from "@levyrail/money";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { readSigningFields } from "./receipt-signing-fields.js";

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
type Item = ActionReceiptV1["verification"]["results"][number];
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
/** `connector_read` (F1 §6): the closed words of the receipt contract, typed against it. */
type ConnectorEvidence = Extract<Item, { check: "connector_read" }>["evidence"];
type ConnectorFailed = Exclude<NonNullable<ConnectorEvidence["failed"]>, "unrecognised">;
type ConnectorError = Exclude<NonNullable<ConnectorEvidence["error"]>, "unrecognised">;
const CONNECTOR_READ_PROVIDERS = ["stripe", "shopify", "notion", "slack", "webflow", "search_console", "discord", "bluesky", "teams", "mailchimp", "woocommerce"] as const satisfies readonly ConnectorEvidence["provider"][]; // prettier-ignore
const CONNECTOR_VERDICTS = ["pass", "mismatch", "unknown"] as const satisfies readonly ConnectorEvidence["verdict"][]; // prettier-ignore
const CONNECTOR_MATCHED_BY = ["reported", "search"] as const;
/**
 * Every value of `T`, each named: a value the contract adds and the list lacks fails typecheck
 * (#1035), so a stored code is never shown as `unrecognised` while the contract documents it.
 */
const every =
  <T extends string>() =>
  <const A extends readonly T[]>(
    list: A &
      ([Exclude<T, A[number]>] extends [never] ? unknown : { missing: Exclude<T, A[number]> }),
  ): readonly T[] =>
    list;
const CONNECTOR_FAILED = every<ConnectorFailed>()([
  "wrong_parent",
  "status",
  "currency",
  "amount",
  "object_older_than_token",
  "object_reused",
  "text",
  "properties",
  "title",
  "author",
]);
const CONNECTOR_ERRORS = every<ConnectorError>()([
  "no_credential",
  "provider_unavailable",
  "read_failed",
  "account_mismatch",
  "invalid_plan",
  "list_truncated",
  "read_truncated",
  "page_not_found",
  "pending",
  "ambiguous",
  "no_match",
  "reported_not_in_payment",
  "reported_not_in_channel",
  "same_second_as_token",
  "item_not_found",
  "not_published",
  "malformed",
  "reported_missing",
  "scope_missing",
  "clock_skew",
  "no_unpublish_event",
  "credential_can_write",
]);
const oneOf = <C extends string>(codes: readonly C[], v: unknown): C | null =>
  typeof v === "string" && (codes as readonly string[]).includes(v) ? (v as C) : null;
/** `http_check` reads one URL like `public_url`, without a read-back before it (LEV-013 §5). */
type HttpError = Exclude<PublicError, "no_link_from_readback">;
const HTTP_CHECK_ERRORS = PUBLIC_URL_ERRORS.filter(
  (c): c is HttpError => c !== "no_link_from_readback",
);
const httpCode = (v: unknown) => known<HttpError>(HTTP_CHECK_ERRORS, v);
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

/** The fields every read of one public URL stores (`public_url`, `http_check`). */
function page(e: Record<string, unknown>, r: { addressClass: string | null }, at: string) {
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
  const addressClass: "public" | "dev_allowed" | null =
    ac === "public" || ac === "dev_allowed" ? ac : null;
  const bytes = int(e.body_bytes);
  return {
    fetched_at: time(e.fetched_at, at),
    url: url(e.url),
    final_url: url(e.final_url),
    redirects,
    http_status: status(e.http_status),
    address_class: addressClass,
    body_bytes: bytes !== null && bytes >= 0 ? bytes : null,
    body_sha256: hex64(e.body_sha256),
  };
}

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
  /** The action is the undo of a CMS post: its read-back answers another question. */
  undo = false,
): Item[] {
  const e = obj(r.evidence);
  const base = { result_id: r.id, result: resultValue(r.result), checked_at: checkedAt } as const;
  if (r.check === "rest_readback") {
    const c = obj(e.checks);
    const read = {
      fetched_at: time(e.fetched_at, checkedAt),
      post_id: pattern(e.post_id, /^\d{1,20}$/),
      status: pattern(e.status, /^[a-z0-9_-]{1,32}$/),
      modified_gmt: wpTime(e.modified_gmt),
    };
    // The read-back of an undo has a token time and checks of its own (ADR-020 §3.2).
    if (undo) {
      const checks =
        typeof c.post_id === "boolean" &&
        typeof c.draft === "boolean" &&
        typeof c.content === "boolean" &&
        typeof c.after_token === "boolean"
          ? { post_id: c.post_id, draft: c.draft, content: c.content, after_token: c.after_token }
          : null;
      const error =
        e.error === "same_second_as_token" || e.error === "no_undo_target"
          ? e.error
          : restCode(e.error);
      const token_at = typeof e.token_at === "string" ? time(e.token_at, checkedAt) : null;
      return [
        {
          ...base,
          check: "rest_readback",
          evidence: { ...read, token_at, checks, error },
        },
      ];
    }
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
          ...read,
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
    return [
      {
        ...base,
        check: "public_url",
        evidence: { ...page(e, r, checkedAt), markers, error: publicCode(e.error) },
      },
    ];
  }
  if (r.check === "http_check") {
    const x = obj(e.expected);
    const c = obj(e.checks);
    const expected = status(x.status);
    // The status check is always declared; a row that does not say it has no typed evidence.
    if (expected === null) return [];
    const flag = (v: unknown) => (typeof v === "boolean" ? v : null);
    return [
      {
        ...base,
        check: "http_check",
        evidence: {
          ...page(e, r, checkedAt),
          expected: {
            status: expected,
            body_contains: x.body_contains === true,
            body_sha256: x.body_sha256 === true,
          },
          checks: {
            status: flag(c.status),
            body_contains: flag(c.body_contains),
            body_sha256: flag(c.body_sha256),
          },
          error: httpCode(e.error),
        },
      },
    ];
  }
  if (r.check === "connector_read") {
    // F1 §6: ids, statuses, amounts and times, each by its own pattern; a stored value the
    // contract does not know is `unrecognised` or null, never copied.
    const provider = oneOf(CONNECTOR_READ_PROVIDERS, e.provider);
    const verdict = oneOf(CONNECTOR_VERDICTS, e.verdict);
    // A row that names no provider or verdict of the contract has no typed evidence.
    if (provider === null || verdict === null) return [];
    const at = (v: unknown) => (v === null || v === undefined ? null : time(v, checkedAt));
    return [
      {
        ...base,
        check: "connector_read",
        evidence: {
          fetched_at: time(e.fetched_at, checkedAt),
          provider,
          verdict,
          object_id: pattern(e.object_id, /^[\x21-\x7e]{1,255}$/),
          object_status: pattern(e.object_status, /^[a-z0-9_-]{1,32}$/),
          amount_minor: pattern(e.amount_minor, /^(0|[1-9][0-9]{0,18})$/),
          currency: pattern(e.currency, /^[A-Z]{3}$/),
          created_at: at(e.created_at),
          last_edited_time: at(e.last_edited_time),
          posted_at: at(e.posted_at),
          // Search Console's keys are written for its evidence only: every other receipt keeps the
          // exact shape it had before they were added (F1b §3.2).
          ...(provider === "search_console"
            ? {
                submitted_at: at(e.submitted_at),
                downloaded_at: at(e.downloaded_at),
                errors_count: pattern(e.errors_count, /^(0|[1-9][0-9]{0,18})$/),
                warnings_count: pattern(e.warnings_count, /^(0|[1-9][0-9]{0,18})$/),
              }
            : {}),
          properties_checked: pattern(e.properties_checked, /^[0-9]{1,2}$/),
          failed: known<ConnectorFailed>(CONNECTOR_FAILED, e.failed),
          matched_by: oneOf(CONNECTOR_MATCHED_BY, e.matched_by),
          error: known<ConnectorError>(CONNECTOR_ERRORS, e.error),
        },
      },
    ];
  }
  return []; // a check with no evidence type is never disclosed (buildReceipt refuses the receipt)
}

/** The server's own answer does not match its contract: a 500, never a wrong receipt. */
function checked<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  // Paths and rule texts only: no stored value reaches the log.
  const why = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  throw new Error(`${what} does not match its contract: ${why}`);
}

/** `ActionStatusV1` of an action row (spec §3.1): one shape for a CMS and a generic target. */
export function statusOf(
  a: typeof actions.$inferSelect,
  /** The action's live undo (ADR-020 §3.6), from `readUndoLinks`; absent: none. */
  link?: UndoLink,
): ActionStatusV1 {
  return checked(
    ActionStatusV1,
    {
      action_id: a.id,
      type: a.type,
      execution_mode: a.executionMode,
      sandbox: a.sandbox,
      workflow_id: a.workflowId,
      site_id: a.siteId,
      post_id: a.postId,
      status: {
        authorization: a.authorizationStatus,
        execution: a.executionStatus,
        verification: a.verificationStatus,
      },
      evidence_level: a.evidenceLevel,
      snapshot_hash: a.snapshotHash,
      expires_at: iso(a.expiresAt),
      closed_at: a.closedAt === null ? null : iso(a.closedAt),
      undoes: a.undoesActionId,
      undo: link?.undo ?? null,
      undone_by: link?.undoneBy ?? null,
    },
    "action status",
  );
}

// --- Cost (spec §4.9, ADR-004b §4): four values per line, exact amounts, rounded up for display.
type Costed = { readonly line: CostLineV1; readonly exact: Rational | null };
const na = (note: string): MoneyAmountV1 => ({ state: "not_applicable", note });
const PENDING: MoneyAmountV1 = { state: "pending" };
/** A known amount: the exact value rounded up to the micro-unit, with `exact` when fractional. */
function knownAmount(r: Rational, basis: string, level?: string): MoneyAmountV1 {
  if (r.num < 0n) throw new Error("a negative cost amount cannot be shown on a receipt");
  return {
    state: "known",
    amount_micros: roundToScale(r, 0, "up").num.toString(),
    basis,
    ...(level !== undefined ? { level } : {}),
    ...(r.den > 1n ? { exact: { num: r.num.toString(), den: r.den.toString() } } : {}),
  };
}
const notApplicable = (kind: string, note: string): Costed => ({
  line: { kind, operation_id: null, cost_status: "NOT_APPLICABLE", amount: na(note) },
  exact: null,
});

/**
 * The generation lines of a workflow: one per model operation, from the cost tables as they are
 * (ADR-004b §4). Anything the contract cannot say truthfully (another currency, an adjustment on
 * an operation that was not released, a missing entry or hold) throws: no line is made up.
 */
async function generationLines(
  tx: Db,
  orgId: string,
  workflowId: string,
  currency: string,
): Promise<Costed[]> {
  const ops = await tx
    .select({ op: modelOperations, currency: priceVersions.currency })
    .from(modelOperations)
    .innerJoin(priceVersions, eq(priceVersions.id, modelOperations.priceVersionId))
    .where(and(eq(modelOperations.orgId, orgId), eq(modelOperations.workflowId, workflowId)))
    .orderBy(asc(modelOperations.createdAt), asc(modelOperations.id));
  const out: Costed[] = [];
  for (const { op, currency: priced } of ops) {
    if (priced !== currency) throw new Error("an operation is priced in another currency");
    const entries = await tx
      .select()
      .from(costEntries)
      .where(and(eq(costEntries.orgId, orgId), eq(costEntries.operationId, op.id)));
    const [hold] = await tx
      .select()
      .from(costReservations)
      .where(and(eq(costReservations.orgId, orgId), eq(costReservations.operationId, op.id)));
    const one = (kind: string) => {
      const [e, more] = entries.filter((x) => x.kind === kind);
      if (e === undefined || more !== undefined)
        throw new Error(`a ${op.costStatus} operation has exactly one ${kind} entry`);
      return { ...e, exact: rational(e.amountNum, e.amountDen) };
    };
    const adjustments = entries.filter((e) => e.kind === "adjustment");
    const status = op.costStatus as CostLineV1["cost_status"];
    const line = { kind: "generation", operation_id: op.id, cost_status: status };
    const estimated = knownAmount(rational(op.costCapMicros), "server_cap");
    if (status === "RELEASED") {
      // Nothing was spent; a charge billed after the release keeps its own label (ADR-004b §3).
      const billed = adjustments.reduce((s, e) => add(s, rational(e.amountNum, e.amountDen)), ZERO);
      const none = na("hold_released");
      const amount = adjustments.length > 0 ? knownAmount(billed, "provider_billing") : none;
      out.push({
        line: { ...line, amount, estimated, reserved: none, metered: none, reconciled: none },
        exact: adjustments.length > 0 ? billed : null,
      });
      continue;
    }
    if (adjustments.length > 0)
      throw new Error("an adjustment on an operation that was not released cannot be shown");
    if (status === "RESERVED" || status === "PENDING") {
      if (hold === undefined) throw new Error("an open operation has no hold");
      const reserved = knownAmount(rational(hold.amountMicros), "server_cap");
      // Pending is never an amount (hard rule 7): the line says what is held instead.
      const amount: MoneyAmountV1 = {
        state: "pending",
        reserved_micros: hold.amountMicros.toString(),
      };
      out.push({
        line: { ...line, amount, estimated, reserved, metered: PENDING, reconciled: PENDING },
        exact: null,
      });
      continue;
    }
    // METERED or RECONCILED: the hold is settled. A metered entry whose source is an operator's
    // decision was charged at the cap by a person, not measured by the provider (ADR-004b §3).
    const reserved = na("hold_settled");
    const usage = one("metered");
    const metered = knownAmount(
      usage.exact,
      usage.sourceRef.startsWith("operator:") ? "operator_decision" : "provider_usage",
    );
    if (status === "METERED") {
      out.push({
        line: { ...line, amount: metered, estimated, reserved, metered, reconciled: PENDING },
        exact: usage.exact,
      });
      continue;
    }
    const billed = one("reconciled");
    const reconciled = knownAmount(billed.exact, "provider_billing", billed.level ?? undefined);
    out.push({
      line: { ...line, amount: reconciled, estimated, reserved, metered, reconciled },
      exact: billed.exact,
    });
  }
  return out;
}

/**
 * The cost line of a delegated action (ADR-007 §2.6; docs/lev-012/spec-generic-read.md §3): its
 * one `action` operation, in the currency of that operation. The estimate and the hold are the
 * customer's figure; what was metered is the customer's report or an operator's decision. An
 * action has no billing source, so nothing is ever reconciled. A row from before the hold was
 * recorded has no operation, and nothing is claimed about it.
 */
async function actionLine(
  tx: Db,
  orgId: string,
  actionId: string,
): Promise<{ readonly costed: Costed; readonly currency: string } | null> {
  const [op] = await tx
    .select()
    .from(modelOperations)
    .where(
      and(
        eq(modelOperations.orgId, orgId),
        eq(modelOperations.actionId, actionId),
        eq(modelOperations.kind, "action"),
      ),
    );
  if (op === undefined) return null;
  if (op.currency === null) throw new Error("an action operation has no currency");
  const entries = await tx
    .select()
    .from(costEntries)
    .where(and(eq(costEntries.orgId, orgId), eq(costEntries.operationId, op.id)));
  const [hold] = await tx
    .select()
    .from(costReservations)
    .where(and(eq(costReservations.orgId, orgId), eq(costReservations.operationId, op.id)));
  if (entries.some((e) => e.kind === "adjustment" || e.kind === "reconciled"))
    throw new Error("an adjustment or a reconciled entry on an action operation cannot be shown");
  const status = op.costStatus as CostLineV1["cost_status"];
  const line = { kind: "action", operation_id: op.id, cost_status: status };
  const estimated = knownAmount(rational(op.costCapMicros), "customer_estimate");
  const reconciled = na("no_billing_source");
  const done = (costed: Costed) => ({ costed, currency: op.currency as string });
  // One metered entry per reported item (none for an empty report: 0 was metered), or the one
  // entry of an operator's decision. An overage entry is the excess of the same money: not added.
  const used = entries.filter((e) => e.kind === "metered");
  const sum = used.reduce((s, e) => add(s, rational(e.amountNum, e.amountDen)), ZERO);
  const byOperator = used.some((e) => e.sourceRef.startsWith("operator:"));
  const basis = byOperator ? "operator_decision" : "customer_reported";
  if (status === "RELEASED") {
    const none = na("hold_released");
    // R6-M1: a hold released by an operator's `not_charged` after some items of the report were
    // metered (the others were held by another operation, 0196) spent what was metered: the
    // budget counts it, so the line says it. With no metered entry it spent nothing, as before.
    const amount = used.length === 0 ? none : knownAmount(sum, basis);
    return done({
      line: { ...line, amount, estimated, reserved: none, metered: none, reconciled: none },
      exact: used.length === 0 ? null : sum,
    });
  }
  if (status === "RESERVED" || status === "PENDING") {
    if (hold === undefined) throw new Error("an open operation has no hold");
    const reserved = knownAmount(rational(hold.amountMicros), "customer_estimate");
    // Pending is never an amount (hard rule 7): the line says what is held instead.
    const amount: MoneyAmountV1 = { state: "pending", reserved_micros: `${hold.amountMicros}` };
    return done({
      line: { ...line, amount, estimated, reserved, metered: PENDING, reconciled },
      exact: null,
    });
  }
  if (status !== "METERED") throw new Error(`an action operation is never ${status}`);
  const metered = knownAmount(sum, basis);
  return done({
    line: {
      ...line,
      amount: metered,
      estimated,
      reserved: na("hold_settled"),
      metered,
      reconciled,
    },
    exact: sum,
  });
}

/** `cost` of a receipt: the total is the rounded-up sum of the exact known amounts. */
function costOf(currency: string, costed: readonly Costed[]): CostV1 {
  const sum = costed.reduce((s, c) => (c.exact === null ? s : add(s, c.exact)), ZERO);
  const micros = roundToScale(sum, 0, "up").num.toString();
  const exact = sum.den > 1n ? { exact: { num: `${sum.num}`, den: `${sum.den}` } } : {};
  const pending = costed.some((c) => c.line.amount.state === "pending");
  return {
    currency,
    lines: costed.map((c) => c.line),
    total: pending
      ? { state: "pending", known_micros: micros, ...exact }
      : { state: "known", amount_micros: micros, ...exact },
  };
}

/**
 * `receipt.vat` (ADR-012 §2.5, api-spec §4.13): null without facts or before settlement, pending
 * until the first block, otherwise the latest block. The block is the pure package's `VatInfo`;
 * its `version` and `as_of` are the row's, whatever keys of that name the stored JSON holds. The
 * receipt's own contract check refuses a block that is not a `VatInfo`.
 */
async function vatOf(tx: Db, actionId: string): Promise<Record<string, unknown> | null> {
  const v = await readVatReceipt(tx, actionId);
  if (v === null) return null;
  if ("status" in v) return { status: v.status };
  return { ...v.block, version: v.version, as_of: iso(v.asOf) };
}

/** Text a reader can be shown as it is stored, else null (spec §3.2 rule 9): the contract's own rule. */
const READABLE = ActionReceiptV1.shape.events.element.shape.reason;
const readable = (v: string | null) => (READABLE.safeParse(v).success ? v : null);
const WORDPRESS_CHECKS = ["rest_readback", "public_url"];

/**
 * The receipt of an action the caller may see (`levyrail.receipt.v1`, spec §3.2, §4.9); the
 * caller has checked ownership (§1.4) in the same transaction. One shape for a CMS and a generic
 * target. The answer is checked against `ActionReceiptV1` before it is returned: a receipt the
 * contract refuses is an error, never an answer.
 */
export async function buildReceipt(
  tx: Db,
  orgId: string,
  actionId: string,
  currency: string,
  /** The API's `LEVYRAIL_RECEIPT_ISSUER`; unset: the receipt has no signing fields (ADR-018 §4). */
  issuer: string | null = null,
  /** Called (no detail) when the signing fields could not be read: the receipt is then served without them. */
  onSigningError?: () => void,
): Promise<ActionReceiptV1> {
  const [a] = await tx
    .select()
    .from(actions)
    .where(and(eq(actions.orgId, orgId), eq(actions.id, actionId)));
  if (a === undefined) throw new Error("action not found");
  const cms = cmsPostTarget(a);
  // The marker row of an erased org (ADR-010 §2.1, §2.5), never a stored value: a customer may
  // have proposed the very JSON a tombstone is.
  const erasedAt = await contentErasedAt(tx, a.orgId);
  const [snap] = await tx.select().from(actionSnapshots).where(eq(actionSnapshots.actionId, a.id));
  const [ap] = await tx
    .select({ p: approvals, name: users.displayName })
    .from(approvals)
    .innerJoin(users, eq(users.id, approvals.approverUserId))
    .where(eq(approvals.actionId, a.id));
  const [policy] =
    a.policyVersion === null
      ? []
      : await tx
          .select({ hash: policies.documentHash })
          .from(policies)
          .where(and(eq(policies.orgId, a.orgId), eq(policies.version, a.policyVersion)));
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
  // After an erasure the event's data is gone, but the transition is kept: the dispatch's own
  // event that left DISPATCHING still says how the attempt ended (the contract replays the same).
  // A managed action has one attempt at most (hard rule 5: never a second).
  if (erasedAt !== null && outcomeOf.size === 0) {
    const left = events.find(
      (e) => e.axis === "execution" && e.fromStatus === "DISPATCHING" && e.source === "dispatch",
    );
    const first = attempts[0];
    const ended = { SUCCEEDED: "succeeded", FAILED: "failed", UNKNOWN: "unknown" } as const;
    if (left !== undefined && first !== undefined && Object.hasOwn(ended, left.toStatus))
      outcomeOf.set(first.attemptNo, ended[left.toStatus as keyof typeof ended]);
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
  // After an erasure the citation is gone with the event's data: the rows shown are those of the
  // latest run (one run records its rows in one transaction, so they share `recorded_at`).
  const rows =
    erasedAt !== null
      ? await tx
          .select()
          .from(verificationResults)
          .where(
            and(
              eq(verificationResults.orgId, a.orgId),
              eq(verificationResults.actionId, a.id),
              sql`${verificationResults.recordedAt} = (select max(v.recorded_at) from verification_results v where v.org_id = ${a.orgId}::uuid and v.action_id = ${a.id}::uuid)`,
            ),
          )
          .orderBy(asc(verificationResults.check), asc(verificationResults.id))
      : citedIds.length === 0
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
  // Of an erased action: what was checked, the result and when; no typed evidence is ever built
  // from a tombstone (ADR-010 §2.5).
  const results =
    erasedAt !== null
      ? rows.map((r) => ({
          result_id: r.id,
          check: r.check,
          result: r.result,
          checked_at: iso(r.checkedAt),
          evidence: null,
        }))
      : rows.flatMap((r) => verificationItem(r, iso(r.checkedAt), a.type === "cms.unpublish_post"));
  // A cited row with no evidence type is refused, not dropped (spec §3.2 rule 7): a receipt
  // that left it out would show a status on less evidence than the database holds.
  if (results.length !== rows.length)
    throw new Error("a cited verification row has no evidence type in the contract");
  // The token and the report of a delegated action (ADR-007 §2.3, §2.5). Whether an unused
  // token has expired is judged on the database clock, as the database itself judges it (0053).
  const [token] = await tx
    .select({
      issuedAt: executionTokens.issuedAt,
      expiresAt: executionTokens.expiresAt,
      redeemed: sql<boolean>`${executionTokens.redeemedAt} IS NOT NULL`,
      revoked: sql<boolean>`${executionTokens.revokedAt} IS NOT NULL`,
      expired: sql<boolean>`${executionTokens.expiresAt} <= clock_timestamp()`,
    })
    .from(executionTokens)
    .where(and(eq(executionTokens.orgId, a.orgId), eq(executionTokens.actionId, a.id)));
  const [report] = await tx
    .select()
    .from(executionReports)
    .where(and(eq(executionReports.orgId, a.orgId), eq(executionReports.actionId, a.id)));
  // The action itself: no per-post fee for the managed publish; a delegated action shows its
  // hold and what was reported. A row from before S4 has no operation: nothing is claimed.
  const own = cms === null ? await actionLine(tx, a.orgId, a.id) : null;
  const cost: Costed[] = [
    cms === null
      ? (own?.costed ??
        // A denied proposal never held anything (ADR-007 §2.6); else a row from before S4.
        notApplicable(
          "action",
          a.authorizationStatus === "DENIED" ? "denied_nothing_held" : "action_hold_not_recorded",
        ))
      : notApplicable("publish", "no_per_publish_fee"),
    ...(a.workflowId === null ? [] : await generationLines(tx, a.orgId, a.workflowId, currency)),
  ];
  const decidedBy = events.find((e) => e.axis === "authorization" && e.source === "policy");
  const stored = obj(decidedBy?.data);
  // The ids the propose transaction stored on the action row (ADR-008 §2.2, amended for #526);
  // a row from before that column has none, and for an ALLOW or DENY its `policy` event does.
  const ruleIds: unknown[] =
    a.policyMatchedRules.length > 0
      ? a.policyMatchedRules
      : Array.isArray(stored.matched_rules)
        ? stored.matched_rules
        : [];
  const storedRules = {
    // The contract's rule id shape; a rule is named once.
    rules: [
      ...new Set(
        ruleIds.filter(
          (r): r is string => typeof r === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(r),
        ),
      ),
    ],
    unreadable: stored.reason === "policy_unreadable",
  };
  const unknown = a.executionStatus === "UNKNOWN";
  const receipt = {
    schema: "levyrail.receipt.v1",
    receipt_id: `rcpt_${a.id}`,
    action_id: a.id,
    workflow_id: a.workflowId,
    type: a.type,
    execution_mode: a.executionMode,
    sandbox: a.sandbox,
    evidence_level: a.evidenceLevel,
    target:
      cms === null
        ? { kind: "generic" }
        : {
            kind: "cms_post",
            site_id: cms.siteId,
            post_id: cms.postId,
            draft_version: cms.draftVersion,
          },
    // The hash as stored; the content of an erased action is null, never the tombstone.
    snapshot: {
      schema: a.snapshotSchema,
      hash: a.snapshotHash,
      content: erasedAt !== null ? null : (snap?.content ?? null),
      erased_at: erasedAt === null ? null : iso(erasedAt),
    },
    // What the propose transaction stored (ADR-008 §2.2): the rules that matched, on the action
    // row, and for a DENY of an unreadable document its reason, in the `policy` event.
    policy:
      a.policyVersion === null || policy === undefined
        ? {
            version: null,
            decision: a.policyDecision,
            matched_rules: [],
            document_hash: null,
            reason: "no_policy",
          }
        : {
            version: a.policyVersion,
            decision: a.policyDecision,
            matched_rules: storedRules.rules,
            document_hash: policy.hash,
            ...(storedRules.unreadable ? { reason: "policy_unreadable" as const } : {}),
          },
    authorization: {
      status: a.authorizationStatus,
      expires_at: iso(a.expiresAt),
      approval:
        ap === undefined
          ? null
          : {
              decision: ap.p.decision === "reject" ? "reject" : "approve",
              snapshot_hash: ap.p.snapshotHash,
              approver: {
                user_id: ap.p.approverUserId,
                display_name: erasedAt !== null ? null : readable(ap.name),
              },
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
      report:
        report === undefined
          ? null
          : {
              outcome: report.outcome,
              late: report.late,
              external_action_id: report.externalActionId,
              reported_at: iso(report.reportedAt),
            },
      // A report redeems the token, on time or late; revoked wins over expired (0053).
      token:
        token === undefined
          ? null
          : {
              issued_at: iso(token.issuedAt),
              expires_at: iso(token.expiresAt),
              state: token.redeemed
                ? "redeemed"
                : token.revoked
                  ? "revoked"
                  : token.expired
                    ? "expired"
                    : "live",
            },
    },
    verification: {
      status: a.verificationStatus,
      // A null plan is the rule of 0015 for a CMS post and an empty plan otherwise (0034).
      planned_checks: a.plannedChecks ?? (cms === null ? [] : WORDPRESS_CHECKS),
      results,
    },
    cost: costOf(own?.currency ?? currency, cost),
    // The block is redacted with the snapshot (ADR-012 §2.6): an erased org's receipt has none.
    vat: erasedAt !== null ? null : await vatOf(tx, a.id),
    // The whole chain, never filtered: the contract replays it (spec §3.2 rule 15).
    events: events.map((e) => ({
      seq: e.seq,
      axis: e.axis,
      from: e.fromStatus,
      to: e.toStatus,
      actor: { kind: e.actorKind, id: e.actorId },
      source: e.source,
      // Text from before the erasure is gone; the system's own word after it is shown.
      reason:
        erasedAt !== null && (e.recordedAt <= erasedAt || e.reason === ERASED_TEXT)
          ? null
          : readable(e.reason),
      occurred_at: iso(e.occurredAt),
    })),
  };
  // An erased org's receipt carries neither field (ADR-018a §2.8: its signatures are deleted with the
  // marker, and the reader refuses it, so there is no erasure oracle).
  // A failed read of them must not make the receipt unreadable: it is served as before signing existed
  // (neither field, which the contract admits), and the failure is reported without detail. Only the
  // host read below follows it, and it fails the same way and is caught, so a database error that
  // aborts the snapshot transaction costs nothing more (the caller's commit of an aborted read-only
  // transaction is a rollback).
  let signing: Awaited<ReturnType<typeof readSigningFields>> = null;
  if (erasedAt === null) {
    try {
      signing = await readSigningFields(tx, a.id, issuer);
    } catch {
      onSigningError?.();
    }
  }
  // `target.host` of a CMS post (ADR-018a §2.5): when a version is signed, the host of its payload
  // alone (none if that payload names no public host); with nothing signed, the one the payload
  // builder gives now (`receipt_target_host`, 0191; R10-F2). Never recomputed here from the site's
  // address. An erased org, or a failed read (reported without detail): none.
  const signedRows = signing?.fields.signatures.length ?? 0;
  let host = signing?.targetHost ?? null;
  if (cms !== null && signedRows === 0 && erasedAt === null) {
    try {
      const read = PublicHost.safeParse(await receiptTargetHost(tx, a.id));
      host = read.success ? read.data : null;
    } catch {
      onSigningError?.();
      host = null;
    }
  }
  const withHost =
    cms === null || host === null ? receipt : { ...receipt, target: { ...receipt.target, host } };
  return checked(ActionReceiptV1, { ...withHost, ...(signing?.fields ?? {}) }, "receipt");
}
