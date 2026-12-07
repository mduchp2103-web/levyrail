// LEV-012 S7 (migration 0056; docs/lev-012/spec.md §9.1; ADR-007 §2.5–§2.6): the result report
// of a delegated action. Runs inside the caller's transaction, with the org already set
// (withOrg): the function takes the tenant from the session, never from an argument. It takes no
// kill switch lock: a report is always accepted.
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { REPORT_COST_STATES, REPORT_OUTCOMES } from "../schema.js";

/**
 * Why the database refused a report. `action_not_found` is one answer for an unknown action,
 * another tenant's, another agent's key and a token that is not this action's.
 */
export const EXECUTION_REPORT_ERROR_CODES = [
  "action_not_found",
  "result_already_reported",
  "idempotency_key_mismatch",
  "report_invalid",
  "usage_invalid",
] as const;
export type ExecutionReportErrorCode = (typeof EXECUTION_REPORT_ERROR_CODES)[number];

export class ExecutionReportError extends Error {
  constructor(
    readonly code: ExecutionReportErrorCode,
    readonly detail: string,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "ExecutionReportError";
  }
}

/** One reported usage item; `amountMicros` is an integer string in the hold's currency. */
export interface ReportedUsageItem {
  readonly provider: string;
  readonly providerRequestId: string;
  readonly amountMicros: string;
}

export type ReportedCost =
  | { readonly state: "unknown" }
  | { readonly state: "reported"; readonly items: readonly ReportedUsageItem[] };

export interface ExecutionReportInput {
  readonly actionId: string;
  /** From the presented token, after its MAC was verified by the caller. */
  readonly tokenId: string;
  /** Hex SHA-256 of the presented token string. */
  readonly tokenHash: string;
  /** The agent key of the request (from the credential). */
  readonly apiKeyId: string;
  readonly outcome: (typeof REPORT_OUTCOMES)[number];
  readonly externalActionId: string | null;
  readonly cost: ReportedCost;
  readonly idempotencyKey: string;
  /** Hex SHA-256 of the canonical request body. */
  readonly fingerprint: string;
  /** True when the action's adapter has a check plan: a verify job follows a live `succeeded`. */
  readonly verify?: boolean;
  /**
   * Of an `x402.payment` only (ADR-009 §2.6): what the agent says it paid, stored as reported
   * with the report row. The database refuses the block for any other action.
   */
  readonly x402?: X402ReportedPayment;
}

/** Addresses in either case (stored lower-case); `amount` in atomic units of `asset`. */
export interface X402ReportedPayment {
  readonly network: string;
  readonly asset: string;
  readonly payer: string;
  readonly payTo: string;
  readonly amount: bigint;
  readonly transaction: string;
}

export interface UsageItemResult {
  readonly provider: string;
  readonly providerRequestId: string;
  /** `unsettled`: an operator had already settled the hold; kept in a cost alert, not metered. */
  readonly status: "recorded" | "duplicate" | "unsettled";
}

export interface ExecutionReport {
  readonly reportId: string;
  readonly actionId: string;
  readonly outcome: (typeof REPORT_OUTCOMES)[number];
  readonly costState: (typeof REPORT_COST_STATES)[number];
  readonly usage: readonly UsageItemResult[];
  /** The token had expired or was revoked: the execution is, or stays, UNKNOWN. */
  readonly late: boolean;
  readonly reportedAt: Date;
  /** The action's execution status after this call. */
  readonly executionStatus: string;
  /** True when this is the stored answer of an earlier, identical report. */
  readonly replayed: boolean;
}

interface Row {
  report_id: string;
  action_id: string;
  outcome: ExecutionReport["outcome"];
  cost_state: ExecutionReport["costState"];
  usage_result: {
    provider: string;
    provider_request_id: string;
    status: UsageItemResult["status"];
  }[];
  late: boolean;
  reported_at: Date | string;
  execution_status: string;
  replayed: boolean;
}

/**
 * Stores the report, redeems the token, ends the execution and settles the reported cost, in
 * the caller's transaction (`report_execution_result`). Throws {@link ExecutionReportError};
 * the transaction is then aborted, as after any failed statement.
 */
export async function reportExecutionResult(
  tx: Db,
  r: ExecutionReportInput,
): Promise<ExecutionReport> {
  const cost =
    r.cost.state === "unknown"
      ? { state: "unknown" }
      : {
          state: "reported",
          items: r.cost.items.map((i) => ({
            provider: i.provider,
            provider_request_id: i.providerRequestId,
            amount_micros: i.amountMicros,
          })),
        };
  const x402 =
    r.x402 === undefined
      ? ""
      : JSON.stringify({
          network: r.x402.network,
          asset: r.x402.asset,
          payer: r.x402.payer,
          pay_to: r.x402.payTo,
          amount: r.x402.amount.toString(),
          transaction: r.x402.transaction,
        });
  let res: unknown;
  try {
    // Always set, so a block of an earlier call in this transaction never reaches this report.
    await tx.execute(sql`select set_config('levyrail.x402_report', ${x402}, true)`);
    res = await tx.execute(
      sql`select * from report_execution_result(${r.actionId}::uuid, ${r.tokenId}::uuid, ${r.tokenHash},
            ${r.apiKeyId}::uuid, ${r.outcome}, ${r.externalActionId}, ${JSON.stringify(cost)}::jsonb,
            ${r.idempotencyKey}, ${r.fingerprint}, ${r.verify === true})`,
    );
  } catch (e) {
    for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
      const code = EXECUTION_REPORT_ERROR_CODES.find((c) => x.message.startsWith(`${c}:`));
      if (code !== undefined)
        throw new ExecutionReportError(code, x.message.slice(code.length + 1).trim(), { cause: e });
    }
    throw e;
  }
  const row = (res as { rows: Row[] }).rows[0];
  if (row === undefined) throw new Error("report_execution_result: the database returned no row");
  return {
    reportId: row.report_id,
    actionId: row.action_id,
    outcome: row.outcome,
    costState: row.cost_state,
    // The replay of a report stored after the org's content was erased reads the tombstone
    // (ADR-010 §2.8): there is no usage to show.
    usage: (Array.isArray(row.usage_result) ? row.usage_result : []).map((u) => ({
      provider: u.provider,
      providerRequestId: u.provider_request_id,
      status: u.status,
    })),
    late: row.late,
    reportedAt: new Date(row.reported_at),
    executionStatus: row.execution_status,
    replayed: row.replayed,
  };
}
