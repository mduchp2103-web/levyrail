// LEV-012 A5a (docs/api-spec-v1.md §4.1; ADR-006 §2.8, ADR-007 §2.6, ADR-008 §2.2): the proposal of
// a delegated, generic action. One transaction writes the action, its snapshot, the policy
// decision, the events it implies and the budget hold; a DENY takes no hold. TypeScript only: the
// tables and the reserve step are those of migrations 0024 to 0051.
import { uuidv7 } from "@levyrail/contracts";
import type { VatFacts } from "@levyrail/contracts/api";
import {
  type AdapterRegistry,
  type Estimate,
  type PolicyDecision,
  type PolicyResult,
  AdapterPayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  checkedVatFacts,
  evaluateStored,
  proposeFingerprint,
  PayloadError,
} from "@levyrail/actions-core";
import { and, eq, sql } from "drizzle-orm";
import { takeActionQuota } from "../api/limits.js";
import type { Db } from "../db.js";
import {
  actionSnapshots,
  actions,
  budgets,
  costReservations,
  jobs,
  modelOperations,
} from "../schema.js";
import { offerChatApproval } from "../chat/prompts.js";
import { connectorAccountMismatch } from "./connectors.js";
import { ActionError, sandboxTypeUnsupported } from "./errors.js";
import { KillSwitchActive, killSwitchCovers } from "./kill-switch.js";
import { latestPolicyVersion } from "./policies.js";
import type { AgentPrincipal } from "./principals.js";
import { transition } from "./transitions.js";
import { X402_PAYMENT_ACTION_TYPE, takeWalletHold, walletRefusal } from "./wallets.js";

export interface GenericProposalInput {
  readonly idempotencyKey: string;
  readonly type: string;
  /** Absent counts as `delegated` (spec §4.1). */
  readonly executionMode?: "managed" | "delegated";
  /** The payload as the client sent it; canonicalised here (ADR-006 §2.8). */
  readonly payload: unknown;
  readonly estimate: { readonly amount_micros: string; readonly currency: string };
  readonly expiresAt: Date;
  /** Latest allowed `expiresAt` of a NEW proposal; a replay is answered before it is read. */
  readonly maxExpiresAt: Date;
  readonly registry: AdapterRegistry;
  readonly refuseUnderKillSwitch: true;
  readonly dailyActionLimit?: number;
  /** The key of the credential, never the body (ADR-008 §2.5). */
  readonly apiKeyId: string | null;
  /**
   * `levyrail.vat_facts.v1` as the client sent it (ADR-012 §2.1): checked here against the closed
   * contract, stored in the snapshot, bound by its hash. Absent: no `vat` key in the snapshot.
   */
  readonly vat?: VatFacts | undefined;
  /**
   * VAT information is off (ADR-012 §6): a new proposal with `vat` is `invalid_payload`
   * `vat_not_available`. After the replay, so that a key that was accepted still gets its action.
   */
  readonly refuseVat?: boolean;
  /**
   * What `buildApprovalMessage(...).buttons` of `@levyrail/notify` says for this proposal
   * (ADR-013 §2.4): whether the chat message of the approval may carry buttons. Absent: no
   * buttons. Read only when the action is left PENDING.
   */
  readonly chatButtons?: boolean;
  /**
   * The limit of the org's sandbox budget when the first sandbox hold makes it (ADR-014 §2.2):
   * the server's configuration, never the body. Needed when the principal's key is a sandbox
   * key, unread otherwise.
   */
  readonly sandboxBudgetLimitMicros?: bigint;
}

export interface GenericProposed {
  readonly actionId: string;
  readonly created: boolean;
  readonly decision: PolicyDecision;
}

/** `check_action_policy_current` (0031) refused the insert: a newer version was published. */
const isStalePolicy = (e: unknown): boolean => {
  for (let x: unknown = e; x instanceof Error; x = x.cause)
    if (
      (x as { code?: unknown }).code === "23514" &&
      x.message.includes("policy_version is not the current policy version")
    )
      return true;
  return false;
};

/** The reserve step of 0019/0050 raised one of the codes it starts its message with. */
export const reserveRefusal = (
  e: unknown,
): "budget_exceeded" | "budget_blocked" | "expired" | null => {
  for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
    if (x.message.includes("budget_exceeded:")) return "budget_exceeded";
    if (x.message.includes("budget_blocked:")) return "budget_blocked";
    if (x.message.includes("a new reservation expires in the future")) return "expired";
  }
  return null;
};

class PolicyMoved extends Error {}

/** True when a string or key anywhere in this JSON value holds U+0000 (W2-2). */
function holdsNul(v: unknown): boolean {
  if (typeof v === "string") return v.includes("\u0000");
  if (Array.isArray(v)) return v.some(holdsNul);
  if (v !== null && typeof v === "object")
    return Object.entries(v).some(([k, x]) => k.includes("\u0000") || holdsNul(x));
  return false;
}

/**
 * Proposes a delegated action. Order of the checks (spec §4.1): a reverse type of ADR-020 (A1,
 * `invalid_payload` `undo_only_type`, a real key), a replay of the key, the kill
 * switch, the adapter's (`unknown_action_type`, `execution_mode_not_allowed`, `invalid_payload`,
 * `expired`), the policy decision, the budget hold. Throws {@link ActionError} (codes
 * `idempotency_conflict`, `unknown_action_type`, `execution_mode_not_allowed`, `invalid_payload`,
 * `expired`, `quota_exceeded`, `budget_unavailable`, `budget_exceeded`, `budget_blocked`,
 * `policy_changed`; for an `x402.payment` also `WalletRefused`) or {@link KillSwitchActive};
 * nothing is written then. Run inside `withOrg`
 * (READ COMMITTED).
 */
export async function proposeGenericAction(
  db: Db,
  principal: AgentPrincipal,
  input: GenericProposalInput,
  now: Date,
): Promise<GenericProposed> {
  const mode = input.executionMode ?? "delegated";
  const sandbox = principal.sandbox === true;
  const sandboxLimit = input.sandboxBudgetLimitMicros;
  if (sandbox && (sandboxLimit === undefined || sandboxLimit <= 0n))
    throw new RangeError("a sandbox proposal needs sandboxBudgetLimitMicros above zero");
  // ADR-020 §3.1, amendment A1: a reverse type is built only by the undo path, from the original's
  // evidence; proposed here it is refused first, whatever its mode or payload. Nothing of this
  // type is ever written here, so no replay is lost. A sandbox key keeps ADR-014 §2.4: the type is
  // not one of its two, which is the same refusal for every other type, known or not.
  if (!sandbox && input.registry.undoOnly(input.type))
    throw new ActionError("invalid_payload", "undo_only_type");
  const adapterPayload = (): ReturnType<typeof canonicalPayload> => {
    try {
      return canonicalPayload(input.payload);
    } catch (e) {
      if (e instanceof PayloadError) throw new ActionError("invalid_payload", e.message);
      throw e;
    }
  };
  const canonical = adapterPayload();
  // Before the fingerprint: facts that fail the contract are refused whatever the key (ADR-012 §2.1).
  let vat: VatFacts | undefined;
  try {
    vat = checkedVatFacts(input.vat, mode);
  } catch (e) {
    if (e instanceof SnapshotError) throw new ActionError("invalid_payload", e.message);
    throw e;
  }
  const fingerprint = proposeFingerprint({
    type: input.type,
    execution_mode: mode,
    payload: canonical,
    estimate: input.estimate,
    ...(vat === undefined ? {} : { vat }),
  });
  const replay = async (): Promise<GenericProposed | undefined> => {
    const [a] = await db
      .select()
      .from(actions)
      .where(
        and(
          eq(actions.orgId, principal.orgId),
          eq(actions.agentId, principal.agentId),
          // ADR-014 §2.3: a key replays the actions of its own kind only.
          eq(actions.sandbox, sandbox),
          eq(actions.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (a === undefined) return undefined;
    if (a.fingerprint !== fingerprint)
      throw new ActionError(
        "idempotency_conflict",
        "this Idempotency-Key was used with another input",
      );
    return { actionId: a.id, created: false, decision: a.policyDecision as PolicyDecision };
  };
  const before = await replay();
  if (before !== undefined) return before;

  const covering = await killSwitchCovers(db, principal.orgId, input.apiKeyId);
  if (covering !== null) throw new KillSwitchActive(covering);

  if (vat !== undefined && input.refuseVat === true)
    throw new ActionError("invalid_payload", "vat_not_available");

  // ADR-014 §2.4, before the registry is asked: for a sandbox key every other type is the same
  // refusal, known or not.
  if (sandbox && input.type !== "http.request" && !input.type.startsWith("custom."))
    throw sandboxTypeUnsupported();
  const adapter = input.registry.resolve(input.type, mode);
  if ("refused" in adapter) throw new ActionError(adapter.refused, adapter.refused);
  if (mode !== "delegated") throw new ActionError("execution_mode_not_allowed", "delegated only");
  if (input.expiresAt.getTime() <= now.getTime() || input.expiresAt > input.maxExpiresAt)
    throw new ActionError("expired", "expires_at must be after now and within 7 days");

  let snapshot: ReturnType<typeof actionSnapshot>;
  let estimate: Estimate;
  let plannedChecks: string[];
  let target: ReturnType<typeof adapter.prepare>["target"];
  try {
    const prepared = adapter.prepare(canonical);
    target = prepared.target;
    estimate = adapter.estimate(prepared, {
      state: "known",
      amount_micros: input.estimate.amount_micros,
      currency: input.estimate.currency,
      basis: "customer_estimate",
    });
    snapshot = actionSnapshot({
      action_type: input.type,
      execution_mode: mode,
      org_id: principal.orgId,
      agent_id: principal.agentId,
      payload_schema: prepared.payload_schema,
      payload: prepared.payload,
      target,
      estimate,
      expires_at: input.expiresAt.toISOString(),
      ...(vat === undefined ? {} : { vat }),
    });
    plannedChecks = adapter.verification_plan(snapshot.snapshot).map((c) => c.check);
  } catch (e) {
    if (e instanceof AdapterPayloadError || e instanceof SnapshotError || e instanceof PayloadError)
      throw new ActionError("invalid_payload", e.message);
    throw e;
  }
  if (estimate.state !== "known") throw new ActionError("invalid_payload", "estimate_required");
  // W2-2, ADR-006 §2.8: no string or key holds U+0000, which PostgreSQL cannot store (22P05).
  // After the adapter, so an adapter that refuses control characters keeps its own code.
  if (holdsNul(snapshot.snapshot))
    throw new ActionError("invalid_payload", "payload: string_invalid");
  // F1 §5: a payload that names a provider host other than the org's connected account is
  // refused before anything is stored, so no approval can bind a host the agent chose.
  if (await connectorAccountMismatch(db, principal.orgId, input.type, snapshot.snapshot.payload))
    throw new ActionError("invalid_payload", "account_mismatch");
  const known = estimate;
  const id = uuidv7();
  const system = { kind: "system" } as const;

  /** One attempt, in its own savepoint: read the policy, decide, insert, hold, apply the decision. */
  const attempt = (): Promise<PolicyResult> =>
    db.transaction(async (tx) => {
      const version = await latestPolicyVersion(tx, principal.orgId);
      // The policy clock is the database's at this moment, never the API server's.
      const clock: unknown = await tx.execute(
        sql`select (extract(epoch from clock_timestamp()) * 1000)::float8 as ms`,
      );
      const rows = Array.isArray(clock) ? clock : (clock as { rows: unknown[] }).rows;
      const dbNow = new Date(Number((rows[0] as { ms: number | string }).ms));
      // Decided from the stored snapshot by the function the preview uses (F5 §2).
      const result = evaluateStored(
        version?.document ?? null,
        { kind: "generic", snapshot: snapshot.snapshot },
        dbNow,
      );
      // The first write of the savepoint, as in the managed proposal: the unit and the action
      // row commit or roll back together, whatever the decision.
      if (
        input.dailyActionLimit !== undefined &&
        !(await takeActionQuota(tx, input.dailyActionLimit))
      )
        throw new ActionError("quota_exceeded", "the daily action quota of this org is used up");
      try {
        await tx.insert(actions).values({
          id,
          orgId: principal.orgId,
          workflowId: null,
          type: input.type,
          agentId: principal.agentId,
          apiKeyId: input.apiKeyId,
          sandbox,
          idempotencyKey: input.idempotencyKey,
          fingerprint,
          targetKind: "generic",
          executionMode: mode,
          policyVersion: version?.version ?? null,
          policyDecision: result.decision,
          policyMatchedRules: [...result.matched_rules],
          plannedChecks,
          snapshotSchema: snapshot.snapshot.schema,
          snapshotHash: snapshot.hash,
          expiresAt: input.expiresAt,
        });
      } catch (e) {
        if (isStalePolicy(e)) throw new PolicyMoved();
        throw e;
      }
      await tx.insert(actionSnapshots).values({
        orgId: principal.orgId,
        actionId: id,
        schemaVersion: snapshot.snapshot.schema,
        content: snapshot.snapshot,
        hash: snapshot.hash,
      });
      // A DENY never takes a hold (ADR-008 §2.2): it is created and closed whatever the budget.
      if (result.decision !== "DENY") {
        await takeHold(
          tx,
          principal.orgId,
          id,
          known,
          input.expiresAt,
          sandbox ? sandboxLimit : undefined,
        );
        // The `expire` job (S5b) ends an offer nobody used and gives the hold back (ADR-007 §2.1).
        await tx.insert(jobs).values({
          orgId: principal.orgId,
          kind: "expire",
          actionId: id,
          runAfter: input.expiresAt,
        });
        // ADR-009 §2.4: after the policy, the kill switch and the cost hold; a refusal raises
        // and the whole proposal rolls back.
        if (input.type === X402_PAYMENT_ACTION_TYPE) await takeWalletHold(tx, id);
      }
      if (result.decision === "REQUIRE_APPROVAL") {
        // f2 §3: the prompts and their deliveries commit with the action or not at all.
        await offerChatApproval(tx, { actionId: id, withButtons: input.chatButtons ?? false });
        return result;
      }
      const data = {
        policy_version: version?.version ?? null,
        decision: result.decision,
        matched_rules: [...result.matched_rules],
        reason: result.reason,
      };
      await transition(
        tx,
        principal.orgId,
        id,
        "authorization",
        "PENDING",
        result.decision === "DENY" ? "DENIED" : "AUTHORIZED",
        system,
        "policy",
        now,
        null,
        data,
      );
      // An ALLOW waits for the agent's token request: there is no dispatch job (ADR-007 §2.2).
      return result;
    });

  let result: PolicyResult;
  try {
    try {
      result = await attempt();
    } catch (e) {
      if (!(e instanceof PolicyMoved)) throw e;
      result = await attempt();
    }
  } catch (e) {
    // A concurrent proposal with the same key may have committed meanwhile: that is the answer.
    const raced = await replay();
    if (raced !== undefined) return raced;
    if (e instanceof PolicyMoved)
      throw new ActionError("policy_changed", "the policy changed during the proposal; try again");
    const refusal = reserveRefusal(e);
    if (refusal === "expired") throw new ActionError("expired", "expires_at is too close");
    if (refusal !== null) throw new ActionError(refusal, refusal);
    const wallet = walletRefusal(e);
    if (wallet !== null) throw wallet;
    throw e;
  }
  return { actionId: id, created: true, decision: result.decision };
}

/** The hold of one action: one cost operation and its reservation, equal to the estimate. */
export async function takeHold(
  tx: Db,
  orgId: string,
  actionId: string,
  estimate: Extract<Estimate, { state: "known" }>,
  expiresAt: Date,
  /** Set for a sandbox action: the limit its sandbox budget is made with (ADR-014 §2.2). */
  sandboxLimit: bigint | undefined,
): Promise<void> {
  let budget: { id: string } | undefined;
  if (sandboxLimit === undefined) {
    [budget] = await tx
      .select({ id: budgets.id })
      .from(budgets)
      .where(
        and(
          eq(budgets.orgId, orgId),
          eq(budgets.currency, estimate.currency),
          eq(budgets.period, "month"),
          // The real budget (ADR-014 §2.2): the sandbox row of 0090 is never a real hold's.
          eq(budgets.sandbox, false),
        ),
      );
  } else {
    // The org's sandbox budget in that currency, made on its first hold (0090). The trigger of
    // 0090 refuses the reservation below if the budget and the action are not of one kind.
    const made: unknown = await tx.execute(
      sql`select ensure_sandbox_budget(${estimate.currency}, ${sandboxLimit.toString()}::numeric) as id`,
    );
    budget = (made as { rows: { id: string }[] }).rows[0];
  }
  if (budget === undefined)
    throw new ActionError("budget_unavailable", "no budget in that currency");
  const [op] = await tx
    .insert(modelOperations)
    .values({
      orgId,
      kind: "action",
      actionId,
      currency: estimate.currency,
      costCapMicros: BigInt(estimate.amount_micros),
    })
    .returning({ id: modelOperations.id });
  if (op === undefined) throw new Error("hold: the operation was not written");
  await tx.insert(costReservations).values({
    orgId,
    budgetId: budget.id,
    operationId: op.id,
    amountMicros: BigInt(estimate.amount_micros),
    expiresAt,
  });
}
