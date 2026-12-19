// ADR-020 §3.1, amendment A3 (§10): the undo of a delegated original. The reverse is a registered
// adapter marked `undo_only`; Levyrail builds its payload from the original's snapshot and the
// target from the original's stored evidence, never from the request (only `summary`).
import { uuidv7 } from "@levyrail/contracts";
import {
  type ActionSnapshotInput,
  type Estimate,
  type PolicyResult,
  type UndoOfSnapshot,
  AdapterPayloadError,
  actionSnapshot,
  canonicalPayload,
  evaluateStored,
} from "@levyrail/actions-core";
import { and, eq, sql } from "drizzle-orm";
import { takeActionQuota } from "../api/limits.js";
import { offerChatApproval } from "../chat/prompts.js";
import type { Db } from "../db.js";
import { actionSnapshots, actions, jobs } from "../schema.js";
import { ActionError, UndoRefused, sandboxTypeUnsupported } from "./errors.js";
import { KillSwitchActive, killSwitchCovers } from "./kill-switch.js";
import { latestPolicyVersion } from "./policies.js";
import { reserveRefusal, takeHold } from "./propose-generic.js";
import { transition } from "./transitions.js";
import {
  type ProposeUndoInput,
  type ProposedUndo,
  type UndoPrincipal,
  PolicyMoved,
  isStalePolicy,
  uniqueViolation,
} from "./undo.js";

type Action = typeof actions.$inferSelect;
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The shapes `slack.delete_message` accepts. Copies (packages/db cannot import the connectors) of
// `CHANNEL`/`SLACK_TS` in packages/connectors-verified/src/slack-delete-message.ts and of the
// worker's checks in apps/worker/src/verify/connector-read.ts: defence in depth, as the reverse's
// `prepare` refuses the same shapes (also `no_known_target`).
const SLACK_CHANNEL = /^[CGD][A-Z0-9]{8,20}$/;
const SLACK_TS = /^[1-9][0-9]{9}\.[0-9]{6}$/;

/** The original's target as its latest verification's independent read named it (§2.2 item 5). */
export interface DelegatedTarget {
  readonly objectId: string;
  readonly objectStatus: string | null;
}

/**
 * The closed map of the reverses of delegated types (ADR-020 §3.1, §3.3): the reverse type and its
 * payload, from the original's target and its own snapshot payload only. A type not here has no
 * undo (default deny), whatever the registry holds. `null`: the target does not name an object
 * the reverse can act on, answered `no_known_target`.
 */
const REVERSES: Readonly<
  Record<
    string,
    { readonly type: string; readonly payload: (t: DelegatedTarget, p: Json) => Json | null }
  >
> = {
  // `object_id` is `<page id>@<created_time>` (F1c §4 item 6); an archived page has nothing to undo.
  "notion.create_page": {
    type: "notion.archive_page",
    payload: (t, p) => {
      const page = t.objectId.split("@")[0] ?? "";
      if (!UUID.test(page) || t.objectStatus !== "active") return null;
      return {
        page_id: page,
        ...(typeof p["account"] === "string" ? { account: p["account"] } : {}),
      };
    },
  },
  // ADR-020 §3.1 table: `channel` and `ts` from the evidence, whose `object_id` is `<channel>:<ts>`
  // (§3.6); the evidence of a post names no status. The channel is also the one the original's own
  // snapshot named: a read that cites another channel is no known target.
  "slack.post_message": {
    type: "slack.delete_message",
    payload: (t, p) => {
      const parts = t.objectId.split(":");
      const [channel, ts] = parts;
      if (parts.length !== 2 || channel === undefined || ts === undefined) return null;
      if (!SLACK_CHANNEL.test(channel) || !SLACK_TS.test(ts) || p["channel"] !== channel)
        return null;
      if (t.objectStatus !== null) return null;
      return {
        channel,
        ts,
        ...(typeof p["account"] === "string" ? { account: p["account"] } : {}),
      };
    },
  },
};

/**
 * The known target of a delegated original: the one `connector_read` row the original's latest
 * verification event cites, with verdict `pass` and an `object_id`. Two rows, another verdict, no
 * row or an erased org (ADR-010) is no known target: null. Run inside `withOrg`.
 */
export async function readDelegatedTarget(
  tx: Db,
  orgId: string,
  actionId: string,
): Promise<DelegatedTarget | null> {
  const r: unknown = await tx.execute(
    sql`select v.evidence, v.result
          from (select e.org_id, e.action_id, e.data
                  from action_events e
                 where e.org_id = ${orgId}::uuid and e.action_id = ${actionId}::uuid
                   and e.axis = 'verification'
                   and not exists (select 1 from org_content_erasures x where x.org_id = e.org_id)
                 order by e.seq desc
                 limit 1) e
          join verification_results v
            on v.org_id = e.org_id and v.action_id = e.action_id and v."check" = 'connector_read'
           and v.id::text in (select jsonb_array_elements_text(e.data->'results'))`,
  );
  const rows = (r as { rows: { evidence: unknown; result: string }[] }).rows;
  if (rows.length !== 1 || rows[0]?.result !== "pass") return null;
  const ev = rows[0].evidence;
  if (!isObj(ev) || ev["verdict"] !== "pass") return null;
  const id = ev["object_id"];
  // A read whose evidence names no status (a Slack post) has none: null, as an explicit null.
  const status = ev["object_status"] ?? null;
  if (typeof id !== "string" || id === "") return null;
  if (status !== null && (typeof status !== "string" || status === "")) return null;
  return { objectId: id, objectStatus: status };
}

export interface DelegatedUndoContext {
  readonly orgId: string;
  readonly principal: UndoPrincipal;
  readonly input: ProposeUndoInput;
  readonly now: Date;
  readonly original: Action;
  readonly storedKey: string;
  readonly fingerprint: (type: string) => string;
  readonly summary: string | null;
  readonly replay: () => Promise<ProposedUndo | undefined>;
  readonly hasLiveUndo: () => Promise<boolean>;
}

/**
 * Proposes the undo of a delegated original (ADR-020 §3.1; A3), after `proposeUndo` checked the
 * principal, the replay, the original's visibility and kind, its execution and that it is no undo.
 * In order: the type (`type_has_no_undo` unless the map names a reverse the registry holds as
 * `undo_only`), a sandbox original (the reverse is no sandbox type, ADR-014 §2.4), a live undo,
 * the known target, the kill switch, the expiry, the payload; then one transaction as a generic
 * proposal: policy (ALLOW becomes REQUIRE_APPROVAL, §2.4), quota, the action with the original's
 * scope (0146), its snapshot with the `undo` block (A3; checked at insert by 0150), the zero hold and
 * the expire job, the approval offer or the DENY.
 */
export async function proposeDelegatedUndo(db: Db, c: DelegatedUndoContext): Promise<ProposedUndo> {
  const { orgId, input, now, original: o } = c;
  const reverse = Object.hasOwn(REVERSES, o.type) ? REVERSES[o.type] : undefined;
  const registry = input.registry;
  if (reverse === undefined || registry === undefined || !registry.undoOnly(reverse.type))
    throw new UndoRefused("type_has_no_undo");
  const adapter = registry.resolve(reverse.type, "delegated");
  if ("refused" in adapter) throw new UndoRefused("type_has_no_undo");
  // Every reverse here is delegated and generic, and the undo copies the original's mode and kind
  // (0146): an original of another shape has no reverse in this map (default deny).
  if (o.executionMode !== "delegated" || o.targetKind !== "generic")
    throw new UndoRefused("type_has_no_undo");
  if (o.sandbox) throw sandboxTypeUnsupported();
  if (await c.hasLiveUndo()) {
    const raced = await c.replay();
    if (raced !== undefined) return raced;
    throw new ActionError("undo_exists", "the action has a live undo");
  }
  const target = await readDelegatedTarget(db, orgId, o.id);
  if (target === null) throw new UndoRefused("no_known_target");
  const [snap] = await db
    .select({ content: actionSnapshots.content })
    .from(actionSnapshots)
    .where(
      and(
        eq(actionSnapshots.orgId, orgId),
        eq(actionSnapshots.actionId, o.id),
        // The snapshot the original was approved on, by its hash (rule 4).
        eq(actionSnapshots.hash, o.snapshotHash),
      ),
    );
  const content: unknown = snap?.content;
  const origPayload = isObj(content) && isObj(content["payload"]) ? content["payload"] : null;
  const origEstimate = isObj(content) && isObj(content["estimate"]) ? content["estimate"] : null;
  const currency = origEstimate?.["currency"];
  if (origPayload === null || typeof currency !== "string")
    throw new Error("undo: a delegated original without its snapshot");
  const payload = reverse.payload(target, origPayload);
  if (payload === null) throw new UndoRefused("no_known_target");

  const covering = await killSwitchCovers(db, orgId, o.apiKeyId);
  if (covering !== null) throw new KillSwitchActive(covering);
  if (input.expiresAt.getTime() <= now.getTime())
    throw new ActionError("expired", "expires_at must be in the future");
  if (input.maxExpiresAt !== undefined && input.expiresAt.getTime() > input.maxExpiresAt.getTime())
    throw new ActionError("expired", "expires_at is too far ahead");

  const undo: UndoOfSnapshot = {
    undoes_action_id: o.id,
    original_snapshot_hash: o.snapshotHash,
    target_state: { object_id: target.objectId, object_status: target.objectStatus },
    // A3: the proposer's words, the only field from the request, shown to the approver.
    summary: c.summary,
  };
  let built: ReturnType<typeof actionSnapshot>;
  let estimate: Estimate;
  let plannedChecks: string[];
  try {
    const prepared = adapter.prepare(canonicalPayload(payload));
    estimate = adapter.estimate(prepared, {
      state: "known",
      amount_micros: "0",
      currency,
      basis: "customer_estimate",
    });
    const snapshotInput: ActionSnapshotInput = {
      action_type: reverse.type,
      execution_mode: "delegated",
      org_id: orgId,
      agent_id: o.agentId,
      payload_schema: prepared.payload_schema,
      payload: prepared.payload,
      target: prepared.target,
      estimate,
      expires_at: input.expiresAt.toISOString(),
      undo,
    };
    built = actionSnapshot(snapshotInput);
    plannedChecks = adapter.verification_plan(built.snapshot).map((x) => x.check);
  } catch (e) {
    // The payload is built from stored rows only: the adapter refusing it is a stored original the
    // reverse cannot name. Any other error (a snapshot Levyrail built) is a bug, never hidden.
    if (e instanceof AdapterPayloadError) throw new UndoRefused("no_known_target");
    throw e;
  }
  if (estimate.state !== "known") throw new Error("undo: a reverse adapter gave no known estimate");
  const known = estimate;
  const { snapshot, hash } = built;
  const id = uuidv7();
  const system = { kind: "system" } as const;
  const fingerprint = c.fingerprint(reverse.type);

  const attempt = (): Promise<PolicyResult> =>
    db.transaction(async (tx) => {
      const version = await latestPolicyVersion(tx, orgId);
      const clock: unknown = await tx.execute(
        sql`select (extract(epoch from clock_timestamp()) * 1000)::float8 as ms`,
      );
      const rows = Array.isArray(clock) ? clock : (clock as { rows: unknown[] }).rows;
      const dbNow = new Date(Number((rows[0] as { ms: number | string }).ms));
      const evaluated = evaluateStored(
        version?.document ?? null,
        { kind: "generic", snapshot },
        dbNow,
      );
      // §2.4: an undo always needs a person's approval; the matched rules are kept as evaluated.
      const result: PolicyResult =
        evaluated.decision === "ALLOW" ? { ...evaluated, decision: "REQUIRE_APPROVAL" } : evaluated;
      if (
        input.dailyActionLimit !== undefined &&
        !(await takeActionQuota(tx, input.dailyActionLimit))
      )
        throw new ActionError("quota_exceeded", "the daily action quota of this org is used up");
      try {
        await tx.insert(actions).values({
          id,
          orgId,
          workflowId: null,
          type: reverse.type,
          agentId: o.agentId,
          apiKeyId: o.apiKeyId,
          sandbox: o.sandbox,
          idempotencyKey: c.storedKey,
          fingerprint,
          targetKind: "generic",
          executionMode: "delegated",
          policyVersion: version?.version ?? null,
          policyDecision: result.decision,
          policyMatchedRules: [...result.matched_rules],
          plannedChecks,
          snapshotSchema: snapshot.schema,
          snapshotHash: hash,
          expiresAt: input.expiresAt,
          undoesActionId: o.id,
          proposedByUserId: c.principal.kind === "person" ? c.principal.userId : null,
        });
      } catch (e) {
        if (isStalePolicy(e)) throw new PolicyMoved();
        throw e;
      }
      await tx.insert(actionSnapshots).values({
        orgId,
        actionId: id,
        schemaVersion: snapshot.schema,
        content: snapshot,
        hash,
      });
      if (result.decision === "REQUIRE_APPROVAL") {
        // A zero hold, as for any delegated action (ADR-008 §2.2), and the expire job.
        await takeHold(tx, orgId, id, known, input.expiresAt, undefined);
        await tx
          .insert(jobs)
          .values({ orgId, kind: "expire", actionId: id, runAfter: input.expiresAt });
        await offerChatApproval(tx, { actionId: id, withButtons: false });
        return result;
      }
      await transition(
        tx,
        orgId,
        id,
        "authorization",
        "PENDING",
        "DENIED",
        system,
        "policy",
        now,
        null,
        {
          policy_version: version?.version ?? null,
          decision: result.decision,
          matched_rules: [...result.matched_rules],
          reason: result.reason,
        },
      );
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
    const raced = await c.replay();
    if (raced !== undefined) return raced;
    if (e instanceof PolicyMoved)
      throw new ActionError("policy_changed", "the policy changed during the proposal; try again");
    if (uniqueViolation(e) === "actions_one_live_undo")
      throw new ActionError("undo_exists", "the action has a live undo");
    const refusal = reserveRefusal(e);
    if (refusal === "expired") throw new ActionError("expired", "expires_at is too close");
    if (refusal !== null) throw new ActionError(refusal, refusal);
    throw e;
  }
  return { actionId: id, snapshotHash: hash, created: true, decision: result.decision };
}
