import { type Rational, ZERO, add, rational, roundToScale } from "@levyrail/money";
import { sql } from "drizzle-orm";
import { type BudgetReading, readBudget } from "../cost/budget-read.js";
import type { Db } from "../db.js";

/**
 * One calendar month (UTC), or any window of at most 31 days (`readReportWindow`, ADR-027 §2.6), of
 * an org, counted by the database (docs/api-spec-v1.md §4.12;
 * docs/debut/f3-whitelabel-report-spec.md §2, §4). Run under `withOrgSnapshot(orgId)`: every
 * number and every row come from one snapshot, and RLS keeps the read to the org.
 *
 * What a row's cost is (hard rule 7; the receipt's rules, apps/api receipt-json):
 * - The operations of an action are its own `action` operation and, for the **first** action of a
 *   workflow only, that workflow's generation operation. A later action of the same workflow
 *   shows no generation cost: the money was spent once, so it is counted once and the rows add up.
 * - Any operation still held (`RESERVED`, `PENDING`): `pending`, no amount.
 * - Otherwise the known figures: the metered entries of a `METERED` operation, the reconciled
 *   entry of a `RECONCILED` one, the adjustments billed on a `RELEASED` one. None: `not_applicable`.
 *   Any `METERED` among them: `metered`; else `reconciled`. The amount is the exact sum, rounded
 *   **up** to the micro-unit.
 * - The cost belongs to the month of the action, whenever the entry was written.
 *
 * Where a figure comes from (F3 §2.3; founder 7/12, #278 7485017170 item 6): the entries of an
 * operation metered from what the customer's side said — the agent's result report
 * (`self_reported`) or a person who settled an UNKNOWN at the hold (`operator_charged_at_cap`), or
 * who said that nothing more was charged (`operator_rest_not_charged`, ADR-004d) —
 * are **self-reported**: Levyrail neither measured nor checked them. Every other metered figure
 * was measured by Levyrail's gateway. A reconciled figure was read from a provider's bill.
 */
export type ReportCostState = "pending" | "metered" | "reconciled" | "not_applicable";

export interface MonthlyReportRow {
  readonly actionId: string;
  readonly createdAt: Date;
  readonly type: string;
  /** A host, never a path or a query; null when the action names no target. */
  readonly target: string | null;
  readonly agentName: string;
  readonly policyDecision: "ALLOW" | "REQUIRE_APPROVAL" | "DENY";
  /**
   * ADR-027 A2 (F8-2): when a person was needed or decided, the authorization's end state is read
   * first: `invalidated` or `expired`, whether or not a person had approved. Otherwise the decision;
   * `waiting` only while the action still waits for a person; null when no person was needed, or
   * none decided before the request was withdrawn.
   */
  readonly approval: "approved" | "refused" | "waiting" | "invalidated" | "expired" | null;
  readonly outcome: "SUCCEEDED" | "FAILED" | "UNKNOWN" | null;
  /** ADR-027 A2 (F8-1): Levyrail's own check of the outcome, as the receipt states it. */
  readonly verification: "VERIFIED" | "FAILED" | "UNKNOWN" | "NOT_CHECKED";
  readonly evidenceLevel: string | null;
  /** A person of the org settled an UNKNOWN end. Their note is not read at all. */
  readonly settledByCustomer: boolean;
  /** The policy version that decided the action (ADR-027 §2.7 export column); null when none. */
  readonly policyVersion: number | null;
  /** The ids of the rules that matched, in evaluation order; empty when none (ADR-027 §2.7). */
  readonly matchedRules: readonly string[];
  /**
   * ADR-031 §2.2: the action's public id when its receipt is public at this snapshot, by the very
   * rule of `GET /public/receipts/{public_id}` (`public_receipt_action`, migration 0097): the latest
   * publication of the action, public, and the action still eligible. Otherwise null.
   */
  readonly publicId: string | null;
  readonly cost:
    | { readonly state: "pending" | "not_applicable" }
    | {
        readonly state: "metered" | "reconciled";
        readonly amountMicros: bigint;
        /** The part of `amountMicros` that is self-reported; 0 when none is. */
        readonly selfReportedMicros: bigint;
        readonly currency: string;
      };
}

/** What the agent reported it paid by x402, per network and asset, in atomic units. */
export interface MonthlyReportX402 {
  readonly network: string;
  readonly asset: string;
  readonly amount: bigint;
  /** How many `succeeded` reports carried a payment. */
  readonly payments: number;
}

/**
 * A window of an org's actions, `from` inclusive to `to` exclusive (UTC), read in one snapshot
 * (ADR-027 §2.6): the same totals, cost and x402 figures as a month, and a page of rows.
 */
export interface ReportWindow {
  readonly from: Date;
  readonly to: Date;
  readonly generatedAt: Date;
  readonly totals: MonthlyReport["totals"];
  readonly cost: MonthlyReport["cost"];
  readonly x402Payments: readonly MonthlyReportX402[];
  /** The number of the window's rows, all of them, read in the same snapshot as `rows`. */
  readonly rowCount: number;
  /** Newest first, at most `limit`. */
  readonly rows: readonly MonthlyReportRow[];
  /** `rowCount` is more than `limit`. */
  readonly more: boolean;
}

export interface MonthlyReport {
  readonly month: string;
  readonly generatedAt: Date;
  readonly totals: {
    readonly proposed: number;
    /** Approvals still valid at the end: an invalidated or expired one is counted apart. */
    readonly approvedByPerson: number;
    /** ADR-027 A2: actions whose `approval` is `invalidated`, and `expired`. */
    readonly invalidated: number;
    readonly expired: number;
    readonly refusedByPerson: number;
    readonly refusedByPolicy: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly unknown: number;
    readonly inProgress: number;
    /** ADR-027 A2: a part of `succeeded`, whose own read by Levyrail did not match. */
    readonly verificationFailed: number;
    readonly succeededByEvidence: {
      readonly verified: number;
      readonly observed: number;
      readonly selfReported: number;
    };
  };
  /** One element per currency, ordered by currency. */
  readonly cost: readonly {
    readonly currency: string;
    readonly meteredMicros: bigint;
    /** `meteredMicros` = `selfReportedMicros` + `measuredMicros`, exactly. */
    readonly selfReportedMicros: bigint;
    readonly measuredMicros: bigint;
    readonly reconciledMicros: bigint;
    readonly pendingActions: number;
  }[];
  /** The current month only, and only when the org has exactly one budget. */
  readonly budget: BudgetReading | null;
  /**
   * The x402 payments of the month's actions as their `succeeded` reports state them, ordered by
   * network and asset. Version 1 checks no chain (F6 D3): every one of them is self-reported.
   */
  readonly x402Payments: readonly MonthlyReportX402[];
  readonly rows: readonly MonthlyReportRow[];
  readonly more: boolean;
}

const MONTH = /^([0-9]{4})-(0[1-9]|1[0-2])$/;

/**
 * ADR-027 A2 (F8-2): a row's approval. When a person was needed (REQUIRE_APPROVAL) or decided, an
 * authorization that ended INVALIDATED or EXPIRED is read first, whatever was decided before.
 * An action no person had to approve reads null, even when its authorization ended so.
 */
function approvalOf(r: {
  readonly policy_decision: string;
  readonly authorization_status: string;
  readonly decision: string | null;
}): MonthlyReportRow["approval"] {
  const person = r.policy_decision === "REQUIRE_APPROVAL" || r.decision !== null;
  if (person && r.authorization_status === "INVALIDATED") return "invalidated";
  if (person && r.authorization_status === "EXPIRED") return "expired";
  if (r.decision === "approve") return "approved";
  if (r.decision === "reject") return "refused";
  if (r.policy_decision === "REQUIRE_APPROVAL" && r.authorization_status === "PENDING")
    return "waiting";
  return null;
}
const rowsOf = <T>(r: unknown): T[] => (Array.isArray(r) ? (r as T[]) : (r as { rows: T[] }).rows);

/** The actions of the month with their cost state: shared by the totals and the rows. */
const costed = (m0: string, m1: string) => sql`
  a AS MATERIALIZED (
    SELECT x.*,
           x.workflow_id IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM actions y
              WHERE y.workflow_id = x.workflow_id AND (y.created_at, y.id) < (x.created_at, x.id)
           ) AS first_of_workflow
      FROM actions x
     WHERE x.org_id = nullif(current_setting('app.org_id', true), '')::uuid
       AND x.created_at >= ${m0}::timestamptz AND x.created_at < ${m1}::timestamptz
       AND NOT x.sandbox
  ),
  ops AS (
    SELECT a.id AS action_id, o.id AS op_id, o.cost_status,
           coalesce(o.currency, pv.currency) AS currency,
           CASE o.cost_status WHEN 'METERED' THEN 'metered' WHEN 'RECONCILED' THEN 'reconciled'
                              WHEN 'RELEASED' THEN 'adjustment' END AS entry_kind,
           (o.cost_status = 'METERED' AND EXISTS (
             SELECT 1 FROM cost_events ev
              WHERE ev.operation_id = o.id AND ev.to_status = 'METERED'
                AND ev.reason IN ('self_reported', 'operator_charged_at_cap', 'operator_rest_not_charged')
           )) AS self_reported
      FROM a
      JOIN model_operations o
        ON (o.kind = 'action' AND o.action_id = a.id)
        OR (o.kind = 'generate' AND a.first_of_workflow AND o.workflow_id = a.workflow_id)
      LEFT JOIN price_versions pv ON pv.id = o.price_version_id
  ),
  known AS (
    SELECT ops.*, (ops.cost_status IN ('METERED', 'RECONCILED') OR EXISTS (
             SELECT 1 FROM cost_entries ce WHERE ce.operation_id = ops.op_id AND ce.kind = 'adjustment'
           )) AS has_figure
      FROM ops
  ),
  st AS (
    SELECT action_id, min(currency) AS currency, count(DISTINCT currency) AS currencies,
           CASE WHEN bool_or(cost_status IN ('RESERVED', 'PENDING')) THEN 'pending'
                WHEN NOT bool_or(has_figure) THEN 'not_applicable'
                WHEN bool_or(cost_status = 'METERED') THEN 'metered'
                ELSE 'reconciled' END AS state
      FROM known GROUP BY action_id
  ),
  amounts AS (
    SELECT k.action_id, k.self_reported, ce.amount_den AS den, sum(ce.amount_num) AS num
      FROM known k JOIN cost_entries ce ON ce.operation_id = k.op_id AND ce.kind = k.entry_kind
     GROUP BY k.action_id, k.self_reported, ce.amount_den
  )`;

/**
 * The `[den, num]` parts of each action's amounts, as JSON, computed once for all actions: `per`
 * has every part and `self_parts` only the self-reported ones. A correlated subquery per row over
 * the unindexed `amounts` costs the square of the window's size, which an export of 50 000 rows
 * cannot afford (ADR-027 §2.7).
 */
const perAction = sql`
  per AS (
    SELECT p.action_id,
           json_agg(json_build_array(p.den::text, p.num::text)) AS parts,
           coalesce(json_agg(json_build_array(p.den::text, p.self_num::text))
                      FILTER (WHERE p.self_num <> 0), '[]'::json) AS self_parts
      FROM (SELECT am.action_id, am.den, sum(am.num) AS num,
                   coalesce(sum(am.num) FILTER (WHERE am.self_reported), 0) AS self_num
              FROM amounts am GROUP BY am.action_id, am.den) p
     GROUP BY p.action_id
  )`;

/**
 * The same parts per (currency, state) group of actions, for the totals: `cnt` counts the groups,
 * `grp` has their amounts by denominator and source, each amount joined to its action once.
 */
const perGroup = sql`
  cnt AS (
    SELECT st.currency, st.state, count(*)::int AS actions, max(st.currencies) AS currencies
      FROM st WHERE st.state <> 'not_applicable' GROUP BY st.currency, st.state
  ),
  grp AS (
    SELECT st.currency, st.state, am.den, am.self_reported, sum(am.num) AS num
      FROM amounts am JOIN st ON st.action_id = am.action_id
     WHERE st.state <> 'not_applicable'
     GROUP BY st.currency, st.state, am.den, am.self_reported
  )`;

type Parts = readonly (readonly [string, string])[];
/** The exact sum of `[den, num]` parts, rounded up to the micro-unit. Never negative. */
function micros(parts: Parts): bigint {
  return roundToScale(exact(parts), 0, "up").num;
}
/** A self-reported figure is whole micro-units (the report and the hold are): anything else is a bug. */
function wholeMicros(parts: Parts): bigint {
  const total = exact(parts);
  if (total.den !== 1n) throw new Error("a self-reported cost is not whole micro-units");
  return total.num;
}
function exact(parts: Parts): Rational {
  const total: Rational = parts.reduce(
    (s, [den, num]) => add(s, rational(BigInt(num), BigInt(den))),
    ZERO,
  );
  if (total.num < 0n) throw new Error("a negative cost cannot be shown on a report");
  return total;
}
function host(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).host.slice(0, 253) || null;
  } catch {
    return null;
  }
}

/** The most days one window may span: a calendar month. */
const MAX_WINDOW_MS = 31 * 86_400_000;
/** The most rows one window returns: the export's 50 000 plus the one that proves "more". */
const MAX_WINDOW_ROWS = 50_001;

/**
 * {@link MonthlyReport}'s figures for any window of at most 31 days (ADR-027 §2.6). Run under
 * `withOrgSnapshot(orgId)`: every number and every row come from one snapshot, so `rowCount` is
 * exact even when it is more than `limit`. `from` is inclusive and `to` exclusive, both UTC.
 */
export async function readReportWindow(
  tx: Db,
  input: { readonly from: Date; readonly to: Date; readonly limit: number },
): Promise<ReportWindow> {
  const { from, to } = input;
  if (
    !(from instanceof Date) ||
    !(to instanceof Date) ||
    Number.isNaN(from.getTime()) ||
    Number.isNaN(to.getTime())
  )
    throw new RangeError("from and to must be valid dates");
  if (to.getTime() <= from.getTime()) throw new RangeError("to must be after from");
  if (to.getTime() - from.getTime() > MAX_WINDOW_MS)
    throw new RangeError("a window is at most 31 days");
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_WINDOW_ROWS)
    throw new RangeError("limit must be an integer from 1 to 50001");
  const m0 = from.toISOString();
  const m1 = to.toISOString();

  const [t] = rowsOf<Record<string, number | string | boolean>>(
    await tx.execute(sql`
      WITH a AS (
        SELECT x.*,
               -- ADR-027 A2: a person was needed or decided; then the end state is read first.
               (x.policy_decision = 'REQUIRE_APPROVAL'
                  OR EXISTS (SELECT 1 FROM approvals p WHERE p.action_id = x.id)) AS person
          FROM actions x
         WHERE x.org_id = nullif(current_setting('app.org_id', true), '')::uuid
           AND x.created_at >= ${m0}::timestamptz AND x.created_at < ${m1}::timestamptz
           AND NOT x.sandbox
      )
      SELECT now() AS generated_at,
             count(*)::int AS proposed,
             (SELECT count(*)::int FROM approvals p JOIN a ON a.id = p.action_id
               WHERE p.decision = 'approve'
                 AND a.authorization_status NOT IN ('INVALIDATED', 'EXPIRED')) AS approved,
             (count(*) FILTER (WHERE person AND authorization_status = 'INVALIDATED'))::int AS invalidated,
             (count(*) FILTER (WHERE person AND authorization_status = 'EXPIRED'))::int AS expired,
             (count(*) FILTER (WHERE execution_status = 'SUCCEEDED' AND verification_status = 'FAILED'))::int AS verification_failed,
             (SELECT count(*)::int FROM approvals p JOIN a ON a.id = p.action_id WHERE p.decision = 'reject'
                 AND a.authorization_status NOT IN ('INVALIDATED', 'EXPIRED')) AS refused,
             (count(*) FILTER (WHERE policy_decision = 'DENY'))::int AS denied,
             (count(*) FILTER (WHERE execution_status = 'SUCCEEDED'))::int AS succeeded,
             (count(*) FILTER (WHERE execution_status = 'FAILED'))::int AS failed,
             (count(*) FILTER (WHERE execution_status = 'UNKNOWN'))::int AS unknown,
             (count(*) FILTER (WHERE execution_status IN ('NOT_STARTED', 'QUEUED', 'DISPATCHING')
                                 AND authorization_status IN ('PENDING', 'AUTHORIZED')))::int AS in_progress,
             (count(*) FILTER (WHERE execution_status = 'SUCCEEDED' AND evidence_level = 'verified'))::int AS verified,
             (count(*) FILTER (WHERE execution_status = 'SUCCEEDED' AND evidence_level = 'observed'))::int AS observed,
             (count(*) FILTER (WHERE execution_status = 'SUCCEEDED' AND evidence_level = 'self_reported'))::int AS self_reported
        FROM a`),
  );
  if (t === undefined) throw new Error("the report totals returned no row");

  const money = rowsOf<{
    currency: string;
    state: string;
    actions: number;
    parts: Parts;
    self_parts: Parts;
    currencies: number | string;
  }>(
    await tx.execute(sql`
      WITH ${costed(m0, m1)}, ${perGroup}
      SELECT cnt.currency, cnt.state, cnt.actions,
             coalesce((SELECT json_agg(json_build_array(z.den::text, z.num::text))
                         FROM (SELECT g.den, sum(g.num) AS num FROM grp g
                                WHERE g.currency = cnt.currency AND g.state = cnt.state
                                GROUP BY g.den) z), '[]'::json) AS parts,
             coalesce((SELECT json_agg(json_build_array(z.den::text, z.num::text))
                         FROM (SELECT g.den, sum(g.num) AS num FROM grp g
                                WHERE g.currency = cnt.currency AND g.state = cnt.state
                                  AND g.self_reported
                                GROUP BY g.den) z), '[]'::json) AS self_parts,
             cnt.currencies
        FROM cnt
       ORDER BY cnt.currency`),
  );
  interface Sum {
    metered: bigint;
    selfReported: bigint;
    reconciled: bigint;
    pending: number;
  }
  const byCurrency = new Map<string, Sum>();
  for (const r of money) {
    if (Number(r.currencies) > 1) throw new Error("an action has costs in two currencies");
    const c = byCurrency.get(r.currency) ?? {
      metered: 0n,
      selfReported: 0n,
      reconciled: 0n,
      pending: 0,
    };
    if (r.state === "pending") c.pending = r.actions;
    else if (r.state === "metered") {
      c.metered = micros(r.parts);
      c.selfReported = wholeMicros(r.self_parts);
    } else {
      c.reconciled = micros(r.parts);
      // A reconciled action has no metered operation, so nothing of it is self-reported.
      if (wholeMicros(r.self_parts) !== 0n) throw new Error("a reconciled cost is self-reported");
    }
    byCurrency.set(r.currency, c);
  }

  interface Raw {
    id: string;
    created_at: Date;
    type: string;
    target_kind: string;
    target_host: string | null;
    base_url: string | null;
    agent_name: string;
    policy_decision: MonthlyReportRow["policyDecision"];
    authorization_status: string;
    decision: string | null;
    execution_status: string;
    evidence_level: string | null;
    verification_status: MonthlyReportRow["verification"];
    settled: boolean;
    policy_version: number | null;
    policy_matched_rules: string[] | null;
    public_id: string | null;
    state: ReportCostState | null;
    currency: string | null;
    currencies: number | string | null;
    parts: Parts;
    self_parts: Parts;
  }
  const raw = rowsOf<Raw>(
    await tx.execute(sql`
      WITH ${costed(m0, m1)}, ${perAction}
      SELECT a.id, a.created_at, a.type, a.target_kind,
             (SELECT s.content -> 'target' ->> 'host' FROM action_snapshots s WHERE s.action_id = a.id) AS target_host,
             (SELECT cs.base_url FROM cms_sites cs WHERE cs.id = a.site_id) AS base_url,
             (SELECT g.name FROM action_agents g WHERE g.id = a.agent_id) AS agent_name,
             a.policy_decision, a.authorization_status,
             (SELECT p.decision FROM approvals p WHERE p.action_id = a.id) AS decision,
             a.execution_status, a.evidence_level, a.verification_status,
             EXISTS (SELECT 1 FROM action_events e
                      WHERE e.action_id = a.id AND e.axis = 'execution' AND e.from_status = 'UNKNOWN'
                        AND e.source = 'operator' AND e.actor_kind = 'user') AS settled,
             a.policy_version, a.policy_matched_rules,
             -- ADR-031 §2.2: the id the public read answers for this action, by its own function
             -- (latest row public, action eligible), so the report and the public page cannot drift.
             -- Only the latest row can pass, so only it is given to the function (one call a row).
             (SELECT l.public_id
                FROM (SELECT p.public_id FROM receipt_publications p
                       WHERE p.action_id = a.id ORDER BY p.seq DESC LIMIT 1) l
               WHERE EXISTS (SELECT 1 FROM public_receipt_action(l.public_id) x
                              WHERE x.action_id = a.id)) AS public_id,
             st.state, st.currency, st.currencies,
             coalesce(per.parts, '[]'::json) AS parts,
             coalesce(per.self_parts, '[]'::json) AS self_parts
        FROM a LEFT JOIN st ON st.action_id = a.id LEFT JOIN per ON per.action_id = a.id
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ${input.limit}`),
  );
  const rows = raw.map((r): MonthlyReportRow => {
    const state = r.state ?? "not_applicable";
    let cost: MonthlyReportRow["cost"];
    if (state === "pending" || state === "not_applicable") cost = { state };
    else {
      if (r.currency === null || Number(r.currencies) > 1)
        throw new Error("an action's cost has no single currency");
      cost = {
        state,
        amountMicros: micros(r.parts),
        selfReportedMicros: wholeMicros(r.self_parts),
        currency: r.currency,
      };
    }
    const outcome = (["SUCCEEDED", "FAILED", "UNKNOWN"] as const).find(
      (s) => s === r.execution_status,
    );
    return {
      actionId: r.id,
      createdAt: new Date(r.created_at),
      type: r.type,
      target:
        r.target_kind === "cms_post" ? host(r.base_url) : (r.target_host?.slice(0, 253) ?? null),
      agentName: r.agent_name,
      policyDecision: r.policy_decision,
      approval: approvalOf(r),
      outcome: outcome ?? null,
      verification: r.verification_status,
      evidenceLevel: r.evidence_level,
      settledByCustomer: r.settled,
      policyVersion: r.policy_version,
      matchedRules: r.policy_matched_rules ?? [],
      publicId: r.public_id,
      cost,
    };
  });

  // What the agent reported it paid (x402_reports, RLS: the org's own), summed in the database:
  // an amount is up to 2^256, never a JS number (hard rule 1).
  const x402 = rowsOf<{ network: string; asset: string; amount: string; payments: number }>(
    await tx.execute(sql`
      SELECT xr.network, xr.asset, sum(xr.amount)::text AS amount, count(*)::int AS payments
        FROM x402_reports xr
        JOIN execution_reports er ON er.id = xr.report_id
        JOIN actions x ON x.id = xr.action_id
       WHERE x.org_id = nullif(current_setting('app.org_id', true), '')::uuid
         AND x.created_at >= ${m0}::timestamptz AND x.created_at < ${m1}::timestamptz
         AND NOT x.sandbox
         AND er.outcome = 'succeeded'
       GROUP BY xr.network, xr.asset ORDER BY xr.network, xr.asset`),
  );

  const n = (k: string) => Number(t[k]);
  const rowCount = n("proposed");
  return {
    from,
    to,
    generatedAt: new Date(t.generated_at as string),
    totals: {
      proposed: n("proposed"),
      approvedByPerson: n("approved"),
      invalidated: n("invalidated"),
      expired: n("expired"),
      refusedByPerson: n("refused"),
      refusedByPolicy: n("denied"),
      succeeded: n("succeeded"),
      failed: n("failed"),
      unknown: n("unknown"),
      inProgress: n("in_progress"),
      verificationFailed: n("verification_failed"),
      succeededByEvidence: {
        verified: n("verified"),
        observed: n("observed"),
        selfReported: n("self_reported"),
      },
    },
    cost: [...byCurrency.entries()].map(([currency, c]) => ({
      currency,
      meteredMicros: c.metered,
      selfReportedMicros: c.selfReported,
      measuredMicros: c.metered - c.selfReported,
      reconciledMicros: c.reconciled,
      pendingActions: c.pending,
    })),
    x402Payments: x402.map((x) => ({
      network: x.network,
      asset: x.asset,
      amount: BigInt(x.amount),
      payments: x.payments,
    })),
    rowCount,
    rows,
    more: rowCount > input.limit,
  };
}

export async function readMonthlyReport(
  tx: Db,
  input: { readonly month: string; readonly limit: number },
): Promise<MonthlyReport> {
  const m = MONTH.exec(input.month);
  if (m === null) throw new RangeError("month must be YYYY-MM");
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 1000)
    throw new RangeError("limit must be an integer from 1 to 1000");
  const year = Number(m[1]);
  const month = Number(m[2]);
  // The database knows no year 0, and the end of 9999-12 has a year of five digits.
  if (year === 0 || (year === 9999 && month === 12))
    throw new RangeError("month must be from 0001-01 to 9999-11");
  // F8-5: `Date.UTC` reads a year of 0 to 99 as 1900 + year, so the year is set on its own.
  const from = new Date(0);
  from.setUTCFullYear(year, month - 1, 1);
  const to = new Date(0);
  to.setUTCFullYear(year, month, 1);
  const w = await readReportWindow(tx, { from, to, limit: input.limit });
  // The budget is the current month's only, and only when the org has exactly one budget.
  let budget: BudgetReading | null = null;
  if (w.generatedAt.getTime() >= from.getTime() && w.generatedAt.getTime() < to.getTime()) {
    const reading = await readBudget(tx);
    if (typeof reading !== "string") budget = reading;
  }
  return {
    month: input.month,
    generatedAt: w.generatedAt,
    totals: w.totals,
    cost: w.cost,
    budget,
    x402Payments: w.x402Payments,
    rows: w.rows,
    more: w.more,
  };
}
