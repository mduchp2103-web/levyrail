// The monthly report (docs/api-spec-v1.md §4.12; docs/debut/f3-whitelabel-report-spec.md §2, §4):
// one calendar month of the session's org, counted by the database in one snapshot. This file
// takes the query, prints amounts as integer strings (hard rule 1) and checks the answer against
// the contract. A pending cost has no amount, never "0" (hard rule 7). Session only; writes nothing.
import { MonthlyReport, ReportQuery } from "@levyrail/contracts/api";
import { readMonthlyReport, withOrgSnapshot } from "@levyrail/db";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { signedInGate } from "./signed-in.js";

/** Rows of an answer (§4.12); the read takes one more to know whether more exist. */
const MAX_ROWS = 500;

export function registerReportRoutes(app: Hono<Env>, deps: ApiDeps): void {
  const signedIn = signedInGate(deps);

  app.get("/v1/report", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    // The query is closed: `month` once, and nothing else.
    const queries = c.req.queries();
    const months = queries.month ?? [];
    const query = ReportQuery.safeParse({ month: months[0] });
    if (Object.keys(queries).some((k) => k !== "month") || months.length !== 1 || !query.success)
      return problemResponse(c, "validation_failed", { detail: "month must be one YYYY-MM" });
    const { orgId } = state.session;
    const r = await withOrgSnapshot(deps.db, orgId, (tx) =>
      readMonthlyReport(tx, { month: query.data.month, limit: MAX_ROWS }),
    );
    const b = r.budget;
    const out = MonthlyReport.safeParse({
      month: r.month,
      generated_at: r.generatedAt.toISOString(),
      totals: {
        proposed: r.totals.proposed,
        approved_by_person: r.totals.approvedByPerson,
        refused_by_person: r.totals.refusedByPerson,
        refused_by_policy: r.totals.refusedByPolicy,
        succeeded: r.totals.succeeded,
        failed: r.totals.failed,
        unknown: r.totals.unknown,
        in_progress: r.totals.inProgress,
        invalidated: r.totals.invalidated,
        expired: r.totals.expired,
        verification_failed: r.totals.verificationFailed,
        succeeded_by_evidence: {
          verified: r.totals.succeededByEvidence.verified,
          observed: r.totals.succeededByEvidence.observed,
          self_reported: r.totals.succeededByEvidence.selfReported,
        },
      },
      cost: r.cost.map((x) => ({
        currency: x.currency,
        metered_micros: x.meteredMicros.toString(),
        self_reported_micros: x.selfReportedMicros.toString(),
        measured_micros: x.measuredMicros.toString(),
        reconciled_micros: x.reconciledMicros.toString(),
        pending_actions: x.pendingActions,
      })),
      budget:
        b === null
          ? null
          : {
              budget_id: b.budgetId,
              currency: b.currency,
              period: { start: b.periodStart.toISOString(), end: b.periodEnd.toISOString() },
              limit_micros: b.limitMicros.toString(),
              spent_micros: b.spentMicros.toString(),
              held_micros: b.heldMicros.toString(),
              available_micros: b.availableMicros.toString(),
              blocked: b.blockedReason !== null,
              blocked_reason: b.blockedReason,
            },
      x402_payments: r.x402Payments.map((x) => ({
        network: x.network,
        asset: x.asset,
        amount: x.amount.toString(),
        payments: x.payments,
      })),
      rows: r.rows.map((x) => ({
        action_id: x.actionId,
        created_at: x.createdAt.toISOString(),
        type: x.type,
        target: x.target,
        agent_name: x.agentName,
        policy_decision: x.policyDecision,
        approval: x.approval,
        outcome: x.outcome,
        evidence_level: x.evidenceLevel,
        verification: x.verification,
        settled_by_customer: x.settledByCustomer,
        cost:
          x.cost.state === "metered" || x.cost.state === "reconciled"
            ? {
                state: x.cost.state,
                amount: {
                  amount_micros: x.cost.amountMicros.toString(),
                  currency: x.cost.currency,
                  self_reported_micros: x.cost.selfReportedMicros.toString(),
                },
              }
            : { state: x.cost.state, amount: null },
      })),
      more: r.more,
    });
    // The answer must match its contract: a mismatch is an error, never a wrong body.
    if (!out.success) throw new Error("a monthly report does not match its contract");
    return c.json(out.data, 200, { "Cache-Control": "no-store" });
  });
}
