import { type Rational, ZERO, add, rational, roundToScale } from "@levyrail/money";
import { sql } from "drizzle-orm";
import { type BudgetReading, readBudget } from "../cost/budget-read.js";
import type { Db } from "../db.js";

/**
 * One calendar month (UTC) of an org, counted by the database (docs/api-spec-v1.md §4.12;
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
  /** `waiting` only while the action still waits for a person; null when nobody decided. */
  readonly approval: "approved" | "refused" | "waiting" | null;
  readonly outcome: "SUCCEEDED" | "FAILED" | "UNKNOWN" | null;
  readonly evidenceLevel: string | null;
  /** A person of the org settled an UNKNOWN end. Their note is not read at all. */
  readonly settledByCustomer: boolean;
  readonly cost:
    | { readonly state: "pending" | "not_applicable" }
    | {
        readonly state: "metered" | "reconciled";
        readonly amountMicros: bigint;
        readonly currency: string;
      };
}

export interface MonthlyReport {
  readonly month: string;
  readonly generatedAt: Date;
  readonly totals: {
    readonly proposed: number;
    readonly approvedByPerson: number;
    readonly refusedByPerson: number;
    readonly refusedByPolicy: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly unknown: number;
    readonly inProgress: number;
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
    readonly reconciledMicros: bigint;
    readonly pendingActions: number;
  }[];
  /** The current month only, and only when the org has exactly one budget. */
  readonly budget: BudgetReading | null;
  readonly rows: readonly MonthlyReportRow[];
  readonly more: boolean;
}

const MONTH = /^([0-9]{4})-(0[1-9]|1[0-2])$/;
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
  ),
  ops AS (
    SELECT a.id AS action_id, o.id AS op_id, o.cost_status,
           coalesce(o.currency, pv.currency) AS currency,
           CASE o.cost_status WHEN 'METERED' THEN 'metered' WHEN 'RECONCILED' THEN 'reconciled'
                              WHEN 'RELEASED' THEN 'adjustment' END AS entry_kind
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
    SELECT k.action_id, ce.amount_den AS den, sum(ce.amount_num) AS num
      FROM known k JOIN cost_entries ce ON ce.operation_id = k.op_id AND ce.kind = k.entry_kind
     GROUP BY k.action_id, ce.amount_den
  )`;

type Parts = readonly (readonly [string, string])[];
/** The exact sum of `[den, num]` parts, rounded up to the micro-unit. Never negative. */
function micros(parts: Parts): bigint {
  const total: Rational = parts.reduce(
    (s, [den, num]) => add(s, rational(BigInt(num), BigInt(den))),
    ZERO,
  );
  if (total.num < 0n) throw new Error("a negative cost cannot be shown on a report");
  return roundToScale(total, 0, "up").num;
}
function host(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).host.slice(0, 253) || null;
  } catch {
    return null;
  }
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
  const m0 = new Date(Date.UTC(year, month - 1, 1)).toISOString();
  const m1 = new Date(Date.UTC(year, month, 1)).toISOString();

  const [t] = rowsOf<Record<string, number | string | boolean>>(
    await tx.execute(sql`
      WITH a AS (
        SELECT x.* FROM actions x
         WHERE x.org_id = nullif(current_setting('app.org_id', true), '')::uuid
           AND x.created_at >= ${m0}::timestamptz AND x.created_at < ${m1}::timestamptz
      )
      SELECT now() AS generated_at,
             (now() >= ${m0}::timestamptz AND now() < ${m1}::timestamptz) AS current,
             count(*)::int AS proposed,
             (SELECT count(*)::int FROM approvals p JOIN a ON a.id = p.action_id WHERE p.decision = 'approve') AS approved,
             (SELECT count(*)::int FROM approvals p JOIN a ON a.id = p.action_id WHERE p.decision = 'reject') AS refused,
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
    currencies: number | string;
  }>(
    await tx.execute(sql`
      WITH ${costed(m0, m1)}
      SELECT st.currency, st.state, count(*)::int AS actions,
             coalesce((SELECT json_agg(json_build_array(z.den::text, z.num::text))
                         FROM (SELECT am.den, sum(am.num) AS num
                                 FROM amounts am JOIN st s2 ON s2.action_id = am.action_id
                                WHERE s2.currency = st.currency AND s2.state = st.state
                                GROUP BY am.den) z), '[]'::json) AS parts,
             max(st.currencies) AS currencies
        FROM st WHERE st.state <> 'not_applicable'
       GROUP BY st.currency, st.state ORDER BY st.currency`),
  );
  const byCurrency = new Map<string, { metered: bigint; reconciled: bigint; pending: number }>();
  for (const r of money) {
    if (Number(r.currencies) > 1) throw new Error("an action has costs in two currencies");
    const c = byCurrency.get(r.currency) ?? { metered: 0n, reconciled: 0n, pending: 0 };
    if (r.state === "pending") c.pending = r.actions;
    else if (r.state === "metered") c.metered = micros(r.parts);
    else c.reconciled = micros(r.parts);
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
    settled: boolean;
    state: ReportCostState | null;
    currency: string | null;
    currencies: number | string | null;
    parts: Parts;
  }
  const raw = rowsOf<Raw>(
    await tx.execute(sql`
      WITH ${costed(m0, m1)}
      SELECT a.id, a.created_at, a.type, a.target_kind,
             (SELECT s.content -> 'target' ->> 'host' FROM action_snapshots s WHERE s.action_id = a.id) AS target_host,
             (SELECT cs.base_url FROM cms_sites cs WHERE cs.id = a.site_id) AS base_url,
             (SELECT g.name FROM action_agents g WHERE g.id = a.agent_id) AS agent_name,
             a.policy_decision, a.authorization_status,
             (SELECT p.decision FROM approvals p WHERE p.action_id = a.id) AS decision,
             a.execution_status, a.evidence_level,
             EXISTS (SELECT 1 FROM action_events e
                      WHERE e.action_id = a.id AND e.axis = 'execution' AND e.from_status = 'UNKNOWN'
                        AND e.source = 'operator' AND e.actor_kind = 'user') AS settled,
             st.state, st.currency, st.currencies,
             coalesce((SELECT json_agg(json_build_array(am.den::text, am.num::text))
                         FROM amounts am WHERE am.action_id = a.id), '[]'::json) AS parts
        FROM a LEFT JOIN st ON st.action_id = a.id
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ${input.limit + 1}`),
  );
  const rows = raw.slice(0, input.limit).map((r): MonthlyReportRow => {
    const state = r.state ?? "not_applicable";
    let cost: MonthlyReportRow["cost"];
    if (state === "pending" || state === "not_applicable") cost = { state };
    else {
      if (r.currency === null || Number(r.currencies) > 1)
        throw new Error("an action's cost has no single currency");
      cost = { state, amountMicros: micros(r.parts), currency: r.currency };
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
      approval:
        r.decision === "approve"
          ? "approved"
          : r.decision === "reject"
            ? "refused"
            : r.policy_decision === "REQUIRE_APPROVAL" && r.authorization_status === "PENDING"
              ? "waiting"
              : null,
      outcome: outcome ?? null,
      evidenceLevel: r.evidence_level,
      settledByCustomer: r.settled,
      cost,
    };
  });

  let budget: BudgetReading | null = null;
  if (t.current === true) {
    const reading = await readBudget(tx);
    if (typeof reading !== "string") budget = reading;
  }
  const n = (k: string) => Number(t[k]);
  return {
    month: input.month,
    generatedAt: new Date(t.generated_at as string),
    totals: {
      proposed: n("proposed"),
      approvedByPerson: n("approved"),
      refusedByPerson: n("refused"),
      refusedByPolicy: n("denied"),
      succeeded: n("succeeded"),
      failed: n("failed"),
      unknown: n("unknown"),
      inProgress: n("in_progress"),
      succeededByEvidence: {
        verified: n("verified"),
        observed: n("observed"),
        selfReported: n("self_reported"),
      },
    },
    cost: [...byCurrency.entries()].map(([currency, c]) => ({
      currency,
      meteredMicros: c.metered,
      reconciledMicros: c.reconciled,
      pendingActions: c.pending,
    })),
    budget,
    rows,
    more: raw.length > input.limit,
  };
}
