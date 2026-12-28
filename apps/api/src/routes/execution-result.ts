// LEV-012 A5c (docs/api-spec-v1.md §4.3; ADR-007 §2.5): `POST /v1/actions/{id}/result`.
// The agent reports what happened with the execution token it was given. The database does the
// work (`reportExecutionResult`: one report per action, the token redeemed, the execution ended,
// the cost metered once per provider request id); this file checks the token, maps the answer
// and keeps every "not yours" the one generic 404. No kill switch check: a report is always taken.
import { type ProblemCode, jcsSha256, parseAgentIdempotencyKey } from "@levyrail/contracts";
import { ReportResultRequest, type ReportResultResponse } from "@levyrail/contracts/api";
import { parseExecutionToken, verifyExecutionToken } from "@levyrail/actions-core";
import {
  ExecutionReportError,
  actions,
  findOwnedAction,
  readExecutionTokenBinding,
  reportExecutionResult,
  withOrg,
} from "@levyrail/db";
import { and, eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { type Env, requireScope } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { notFound, parseBody } from "./actions.js";
import { agentPrincipal } from "./agent-principal.js";
import { busyAnswer, databaseBusy } from "./database-busy.js";

/** The largest amount one ledger row holds (`bigint`). */
const LEDGER_MAX_MICROS = 9_223_372_036_854_775_807n;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const fail = (c: Context<Env>, code: ProblemCode, detail?: string) =>
  problemResponse(c, code, detail === undefined ? {} : { detail });

export function registerExecutionResultRoute(app: Hono<Env>, deps: ApiDeps): void {
  app.post("/v1/actions/:id/result", requireScope(deps, "actions:write"), async (c) => {
    const key = c.get("auth");
    if (key.agentId === undefined || key.keyId === null)
      return fail(c, "wrong_principal_kind", "needs an agent key");
    const keyId = key.keyId;
    const agentId = key.agentId;
    const id = c.req.param("id");
    const body = await parseBody(c, ReportResultRequest);
    if (body instanceof Response) return body;
    const idem = parseAgentIdempotencyKey(c.req.header("Idempotency-Key"));
    if (!idem.ok) return fail(c, idem.problem.code, idem.problem.detail);
    // A wrong, foreign, malformed or oversized token, an unknown id and another agent's action are
    // the same 404 (spec §4.3). Without signing keys no token can exist.
    const parsed = parseExecutionToken(body.execution_token);
    const keys = deps.tokenKeys;
    if (!UUID.test(id) || parsed === null || keys === undefined) return notFound();
    try {
      const out = await withOrg(deps.db, key.orgId, async (tx) => {
        const owned = await findOwnedAction(tx, agentPrincipal(key, agentId), id);
        if (owned === undefined) return null;
        const binding = await readExecutionTokenBinding(tx, id);
        if (binding === null) return null;
        const verdict = verifyExecutionToken(keys, body.execution_token, {
          tokenId: parsed.tokenId,
          actionId: id,
          orgId: binding.orgId,
          snapshotHash: binding.snapshotHash,
          reservationId: binding.reservationId,
          expiresAtSeconds: parsed.expiresAtSeconds,
        });
        if (!verdict.ok) return null;
        // ADR-009 §2.6 (spec §4.14): the `x402` block is for an `x402.payment` only, and its
        // `transaction` is the action's `external_action_id` (another value is a contradiction).
        const x402 = body.x402;
        if (x402 !== undefined) {
          if (owned.type !== "x402.payment")
            return { invalid: "x402 is for an x402.payment action only" };
          if (body.external_action_id !== undefined && body.external_action_id !== x402.transaction)
            return { invalid: "external_action_id is the x402 transaction" };
        }
        // Each amount is within the ledger's range (the contract); their sum must be too (F13-9).
        if (
          body.cost.state === "reported" &&
          body.cost.items.reduce((n, i) => n + BigInt(i.amount_micros), 0n) > LEDGER_MAX_MICROS
        )
          return { invalid: "the reported amounts add up to more than can be recorded" };
        const report = await reportExecutionResult(tx, {
          actionId: id,
          tokenId: parsed.tokenId,
          tokenHash: verdict.tokenHash,
          apiKeyId: keyId,
          outcome: body.outcome,
          externalActionId: x402?.transaction ?? body.external_action_id ?? null,
          cost:
            body.cost.state === "unknown"
              ? { state: "unknown" }
              : {
                  state: "reported",
                  items: body.cost.items.map((i) => ({
                    provider: i.provider_id,
                    providerRequestId: i.provider_request_id,
                    amountMicros: i.amount_micros,
                  })),
                },
          idempotencyKey: idem.key,
          // The whole canonical body, token included: the same key with anything else is a mismatch.
          fingerprint: jcsSha256(body),
          // The checks come from the action's plan, never from the body (ADR-007 §2.5).
          verify: (owned.plannedChecks ?? []).length > 0,
          // Stored as reported (form checked by the contract); the database compares it with
          // the approved snapshot, lists a mismatch and raises the alert (0062, 0071).
          ...(x402 === undefined
            ? {}
            : {
                x402: {
                  network: x402.network,
                  asset: x402.asset,
                  payer: x402.payer,
                  payTo: x402.pay_to,
                  amount: BigInt(x402.amount),
                  transaction: x402.transaction,
                },
              }),
        });
        const [a] = await tx
          .select({ evidenceLevel: actions.evidenceLevel })
          .from(actions)
          .where(and(eq(actions.orgId, key.orgId), eq(actions.id, id)));
        return { report, evidenceLevel: a?.evidenceLevel ?? null };
      });
      if (out === null) return notFound();
      if ("invalid" in out) return fail(c, "validation_failed", out.invalid);
      const { report, evidenceLevel } = out;
      const res: ReportResultResponse = {
        action_id: id,
        execution_status: report.executionStatus as ReportResultResponse["execution_status"],
        evidence_level: evidenceLevel as ReportResultResponse["evidence_level"],
        late: report.late,
        cost:
          body.cost.state === "unknown"
            ? { state: "unknown" }
            : {
                state: "reported",
                items: body.cost.items.map((i, n) => ({
                  provider_id: i.provider_id,
                  provider_request_id: i.provider_request_id,
                  amount_micros: i.amount_micros,
                  // The frozen contract has two statuses: an item the database did not meter
                  // (a repeat, or a hold an operator had already settled) is never `recorded`.
                  status: report.usage[n]?.status === "recorded" ? "recorded" : "duplicate",
                })),
              },
      };
      return c.json(res, report.replayed ? 200 : 201);
    } catch (e) {
      // F14-9: a wait or an order the database ended. The one transaction above rolled back whole.
      if (databaseBusy(e)) return busyAnswer(c);
      if (!(e instanceof ExecutionReportError)) throw e;
      switch (e.code) {
        case "action_not_found":
          return notFound();
        case "result_already_reported":
        case "idempotency_key_mismatch":
          return fail(c, e.code);
        case "report_invalid":
        case "usage_invalid":
          return fail(c, "validation_failed", e.detail);
      }
    }
  });
}
