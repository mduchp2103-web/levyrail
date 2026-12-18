import { cmsUnpublishSnapshot, jcsSha256, normalizeText, uuidv7 } from "@levyrail/contracts";
import {
  type AdapterRegistry,
  type PolicyDecision,
  type PolicyResult,
  cmsUnpublishAdapter,
  evaluateStored,
} from "@levyrail/actions-core";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { takeActionQuota } from "../api/limits.js";
import { offerChatApproval } from "../chat/prompts.js";
import type { Db } from "../db.js";
import { actionSnapshots, actions, cmsSites, users } from "../schema.js";
import { ActionError, UndoRefused } from "./errors.js";
import { KillSwitchActive, killSwitchCovers } from "./kill-switch.js";
import { latestPolicyVersion } from "./policies.js";
import { transition } from "./transitions.js";
import { proposeDelegatedUndo } from "./undo-delegated.js";

/** The target's last known state, from the original's stored evidence (ADR-020 §2.2 item 5). */
export interface UndoTarget {
  readonly status: string;
  readonly modifiedGmt: string;
  readonly contentHash: string;
}

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/**
 * The known target of a managed `cms_post` original (ADR-020 §2.2 item 5, §3.1): the
 * `rest_readback` row that the original's latest verification event cites. The read must have
 * identified this action's post (`checks.post_id` true, the same `post_id`), found it published
 * (`checks.published` true, `status` `publish`) and given its `modified_gmt` and content hash,
 * and the run must cite exactly one such read; a pass is not needed (a verification FAILED for a changed title still names the post and
 * its time, §2.2). Missing evidence, a read that failed (`read_failed`, `incomplete_readback`) or
 * that named another post is no known target: null, which the caller answers `no_known_target`.
 * Neither is anything of an erased org (ADR-010): the undo's read-back compares the original's
 * title and content hash, which erasure removed, so the reverse could not be verified (rule 6).
 * Only the action of `orgId` is read (the credential's org, §2.1), and the row must be of the
 * same action and org as the event. Run inside `withOrg`.
 */
export async function readUndoTarget(
  tx: Db,
  orgId: string,
  actionId: string,
): Promise<UndoTarget | null> {
  const r: unknown = await tx.execute(
    sql`select v.evidence, a.post_id
          from (select e.org_id, e.action_id, e.data
                  from action_events e
                 where e.org_id = ${orgId}::uuid and e.action_id = ${actionId}::uuid
                   and e.axis = 'verification'
                   -- An erased org's content is gone (ADR-010): the reverse could not be checked
                   -- against the original's title and text (rule 6), so nothing is a known target.
                   and not exists (select 1 from org_content_erasures x where x.org_id = e.org_id)
                 order by e.seq desc
                 limit 1) e
          join actions a on a.id = e.action_id and a.org_id = e.org_id
          join verification_results v
            on v.org_id = e.org_id and v.action_id = e.action_id and v."check" = 'rest_readback'
           and v.id::text in (select jsonb_array_elements_text(e.data->'results'))`,
  );
  // Exactly one read of the post in that run: two reads could disagree, and no rule picks one.
  const rows = (r as { rows: { evidence: unknown; post_id: string | null }[] }).rows;
  if (rows.length !== 1) return null;
  const ev = rows[0]?.evidence;
  if (typeof ev !== "object" || ev === null) return null;
  const e = ev as Record<string, unknown>;
  const checks = e["checks"];
  if (typeof checks !== "object" || checks === null) return null;
  const c = checks as Record<string, unknown>;
  // The read named this action's post and found it published: an undo makes a published post a
  // draft (§3.2). A post the read found in another state (draft, trash, private, future) is not
  // the result of the original, so unpublishing it is no reverse: no known target (default deny).
  if (c["post_id"] !== true || c["published"] !== true) return null;
  if (e["post_id"] !== rows[0]?.post_id) return null;
  const status = text(e["status"]);
  const modifiedGmt = text(e["modified_gmt"]);
  const contentHash = text(e["content_hash"]);
  if (status !== "publish" || modifiedGmt === null || contentHash === null) return null;
  return { status, modifiedGmt, contentHash };
}

/**
 * Who proposes an undo (ADR-020 §3.5, D-u1), from the credential, never the body: an agent key
 * (its agent's own actions only) or a person (a session or a human key, managed types only).
 */
export type UndoPrincipal =
  | {
      readonly kind: "agent";
      readonly orgId: string;
      readonly agentId: string;
      /** The key is a sandbox key (ADR-014 §2.1); absent means a real key. */
      readonly sandbox?: boolean;
    }
  | { readonly kind: "person"; readonly orgId: string; readonly userId: string };

export interface ProposeUndoInput {
  /** The original action, from the path. */
  readonly actionId: string;
  /** The caller's `Idempotency-Key` as sent; a person's is stored as `user:<user id>:<key>`. */
  readonly idempotencyKey: string;
  /** The proposer's own words for the approver (§3.5), or null. */
  readonly summary: string | null;
  readonly expiresAt: Date;
  /** Latest allowed `expiresAt` for a new undo (the API passes now + 7 days). */
  readonly maxExpiresAt?: Date;
  /** The org's daily action quota (ADR-005 §2.10), as for any proposal. */
  readonly dailyActionLimit?: number;
  /**
   * The registry the reverse adapter of a delegated original is taken from (ADR-020 §3.1): only an
   * adapter marked `undo_only` counts. Absent: no delegated original has an undo (default deny).
   */
  readonly registry?: AdapterRegistry;
  /** The limit of the org's sandbox budget, as for a sandbox proposal (ADR-014 §2.2). */
  readonly sandboxBudgetLimitMicros?: bigint;
}

export interface ProposedUndo {
  readonly actionId: string;
  readonly snapshotHash: string;
  readonly created: boolean;
  readonly decision: PolicyDecision;
}

/** The roles that may approve (ADR-017 §2.6), hence propose an undo as a person (§3.5). */
const UNDO_ROLES = new Set(["owner", "admin", "approver"]);

/** A unique violation's constraint name, through the driver's wrapping; else null. */
export function uniqueViolation(e: unknown): string | null {
  for (let x: unknown = e; x instanceof Error; x = x.cause) {
    const c = x as { code?: unknown; constraint?: unknown };
    if (c.code === "23505" && typeof c.constraint === "string") return c.constraint;
  }
  return null;
}

/** `check_action_policy_current` (0031) refused the insert: a newer version was published. */
export function isStalePolicy(e: unknown): boolean {
  for (let x: unknown = e; x instanceof Error; x = x.cause)
    if (
      (x as { code?: unknown }).code === "23514" &&
      x.message.includes("policy_version is not the current policy version")
    )
      return true;
  return false;
}

export class PolicyMoved extends Error {}

/**
 * Proposes the undo of a published post (ADR-020 §2, §3.1, §3.5; §6 item 2): a new
 * `cms.unpublish_post` action that reverses `input.actionId`, built by Levyrail from the
 * original's row, snapshot and stored evidence, never from the request (only `summary`).
 * In order:
 * 1. a person must hold an approving role, checked here as well as in the route (default deny);
 * 2. the replay: the action already stored under this key is the answer, or a conflict;
 * 3. the original, by id in the credential's org only (§2.1); an agent sees its own agent's
 *    actions of its own kind (real or sandbox) only; otherwise `not_found`;
 * 4. a person and a delegated original: `agent_must_propose` (§3.5);
 * 5. the reasons of §2.2, in the order of §3.4; the type: `cms.publish_post` is reversed here, a
 *    delegated type by {@link proposeDelegatedUndo} when its closed map names a reverse that
 *    `input.registry` holds as `undo_only`; every other type is `type_has_no_undo` (§3.3, default
 *    deny); then a live undo (`undo_exists`, item 4) before an unknown target (`no_known_target`);
 * 6. the kill switch on the org, the original's key or the system (D-u2), then the expiry;
 * 7. the insert, decided by the org's policy as a forward proposal is, except that ALLOW becomes
 *    REQUIRE_APPROVAL with the matched rules kept (§2.4); DENY closes it. The quota unit is taken
 *    with the row, as for `cms.publish_post`, which holds no budget in v1 (§2.6).
 * The database checks the copied scope, the original's state and one live undo again at insert
 * (0145, 0146); `actions_one_live_undo` and `actions_one_open_per_post` are answered by name.
 * Nothing is written on the original (§2.7). Run inside `withOrg` (READ COMMITTED).
 * Left to the caller, which the route does before this runs:
 * - the claim of the request's key in `idempotency_keys`: a person's two concurrent requests with
 *   one key for originals of two agents are two rows here (the unique key includes the agent);
 * - the kill switch of the calling key: only the original's key and the org are checked here;
 * - an agent key that starts with `user:` is refused (#1647); the CHECK of 0145 refuses it too.
 */
export async function proposeUndo(
  db: Db,
  principal: UndoPrincipal,
  input: ProposeUndoInput,
  now: Date,
): Promise<ProposedUndo> {
  const orgId = principal.orgId;
  if (principal.kind === "person") {
    const [u] = await db
      .select({ role: users.role })
      .from(users)
      .where(and(eq(users.id, principal.userId), eq(users.orgId, orgId)));
    if (u === undefined || !UNDO_ROLES.has(u.role))
      throw new ActionError("forbidden", "the role may not propose an undo in this org");
  }
  const storedKey =
    principal.kind === "person"
      ? `user:${principal.userId}:${input.idempotencyKey}`
      : input.idempotencyKey;
  const summary = input.summary === null ? null : normalizeText(input.summary);
  // The request is the original and the summary; the type is the reverse the undo was stored with,
  // so a replay compares against the stored row's own type (cms rows replay as before).
  const fingerprintOf = (type: string) => jcsSha256({ type, undoes: input.actionId, summary });
  const fingerprint = fingerprintOf("cms.unpublish_post");
  const replay = async (): Promise<ProposedUndo | undefined> => {
    const [a] = await db
      .select()
      .from(actions)
      .where(
        and(
          eq(actions.orgId, orgId),
          eq(actions.idempotencyKey, storedKey),
          principal.kind === "agent"
            ? and(
                eq(actions.agentId, principal.agentId),
                // A sandbox key never sees a real action, nor a real key a sandbox one (ADR-014).
                eq(actions.sandbox, principal.sandbox === true),
              )
            : eq(actions.proposedByUserId, principal.userId),
        ),
      );
    if (a === undefined) return undefined;
    if (a.fingerprint !== fingerprintOf(a.type))
      throw new ActionError(
        "idempotency_conflict",
        "this Idempotency-Key was used with another input",
      );
    return {
      actionId: a.id,
      snapshotHash: a.snapshotHash,
      created: false,
      decision: a.policyDecision as PolicyDecision,
    };
  };
  const before = await replay();
  if (before !== undefined) return before;

  const [o] = await db
    .select()
    .from(actions)
    .where(and(eq(actions.id, input.actionId), eq(actions.orgId, orgId)));
  if (
    o === undefined ||
    (principal.kind === "agent" &&
      (o.agentId !== principal.agentId || o.sandbox !== (principal.sandbox === true)))
  )
    throw new ActionError("not_found", "action not found");
  if (principal.kind === "person" && o.executionMode !== "managed")
    throw new UndoRefused("agent_must_propose");
  if (o.executionStatus !== "SUCCEEDED") throw new UndoRefused("execution_not_succeeded");
  if (o.undoesActionId !== null) throw new UndoRefused("is_undo");
  if (o.type !== "cms.publish_post")
    return proposeDelegatedUndo(db, {
      orgId,
      principal,
      input,
      now,
      original: o,
      storedKey,
      fingerprint: fingerprintOf,
      summary,
      replay,
      hasLiveUndo: () => hasLiveUndo(db, orgId, o.id),
    });
  // §2.2 item 4 before item 5: a live undo is named even when the target is no longer known
  // (an org erased after its undo). The index of 0146 decides races at insert.
  if (await hasLiveUndo(db, orgId, o.id)) {
    // The live undo may be this key's, committed since the first look: its answer, as at insert.
    const raced = await replay();
    if (raced !== undefined) return raced;
    throw new ActionError("undo_exists", "the action has a live undo");
  }
  const target = await readUndoTarget(db, orgId, o.id);
  if (target === null) throw new UndoRefused("no_known_target");
  // A cms_post original has these (actions_target_shape); their absence is a broken invariant.
  if (
    o.workflowId === null ||
    o.siteId === null ||
    o.postId === null ||
    o.sourceDraftDigest === null
  )
    throw new Error("undo: a cms_post original without its target columns");

  // D-u2: the switch covers the undo like any action, by the original's key (copied, §2.1),
  // whoever proposes it.
  const covering = await killSwitchCovers(db, orgId, o.apiKeyId);
  if (covering !== null) throw new KillSwitchActive(covering);
  if (input.expiresAt.getTime() <= now.getTime())
    throw new ActionError("expired", "expires_at must be in the future");
  if (input.maxExpiresAt !== undefined && input.expiresAt.getTime() > input.maxExpiresAt.getTime())
    throw new ActionError("expired", "expires_at is too far ahead");
  const [site] = await db
    .select({ baseUrl: cmsSites.baseUrl })
    .from(cmsSites)
    .where(and(eq(cmsSites.id, o.siteId), eq(cmsSites.orgId, orgId)));
  if (site === undefined) throw new ActionError("not_found", "action not found");

  const { snapshot, hash } = cmsUnpublishSnapshot({
    org_id: orgId,
    agent_id: o.agentId,
    site_id: o.siteId,
    post_id: o.postId,
    undoes_action_id: o.id,
    original_snapshot_hash: o.snapshotHash,
    target_state: {
      status: target.status,
      modified_gmt: target.modifiedGmt,
      content_hash: target.contentHash,
    },
    summary,
    expires_at: input.expiresAt.toISOString(),
  });
  const id = uuidv7();
  const system = { kind: "system" } as const;
  const { workflowId, siteId, postId, sourceDraftDigest } = o;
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
        { kind: "managed_cms", site_base_url: site.baseUrl, action_type: "cms.unpublish_post" },
        dbNow,
      );
      // §2.4: an undo always needs a person's approval; ALLOW does not apply. The matched rules and
      // the reason are kept as evaluated; the receipt says why the ALLOW did not apply from
      // `undoes_action_id` (the reason is a closed list of the policy engine).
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
          workflowId,
          type: "cms.unpublish_post",
          agentId: o.agentId,
          apiKeyId: o.apiKeyId,
          idempotencyKey: storedKey,
          fingerprint,
          policyVersion: version?.version ?? null,
          policyDecision: result.decision,
          policyMatchedRules: [...result.matched_rules],
          siteId,
          postId,
          draftVersion: target.modifiedGmt,
          sourceDraftDigest,
          snapshotSchema: snapshot.schema,
          snapshotHash: hash,
          // The type's own plan (ADR-020 §3.2): `rest_readback` only, so the verification needs
          // that one check and never the `public_url` of a published post (0106).
          plannedChecks: cmsUnpublishAdapter.verification_plan(snapshot).map((c) => c.check),
          expiresAt: input.expiresAt,
          undoesActionId: o.id,
          proposedByUserId: principal.kind === "person" ? principal.userId : null,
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
    const raced = await replay();
    if (raced !== undefined) return raced;
    if (e instanceof PolicyMoved)
      throw new ActionError("policy_changed", "the policy changed during the proposal; try again");
    const name = uniqueViolation(e);
    if (name === "actions_one_live_undo")
      throw new ActionError("undo_exists", "the action has a live undo");
    if (name === "actions_one_open_per_post") {
      // A live undo of this original is itself open on the post and meets this index first;
      // the caller is told what holds the post (the index of 0146 alone would not be reached).
      if (await hasLiveUndo(db, orgId, o.id))
        throw new ActionError("undo_exists", "the action has a live undo");
      throw new ActionError("target_busy", "another action on this post is open");
    }
    throw e;
  }
  return { actionId: id, snapshotHash: hash, created: true, decision: result.decision };
}

/** Whether `actionId` has an undo that `actions_one_live_undo` (0146) counts as live. */
async function hasLiveUndo(db: Db, orgId: string, actionId: string): Promise<boolean> {
  const rows = await db
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.orgId, orgId),
        eq(actions.undoesActionId, actionId),
        inArray(actions.authorizationStatus, ["PENDING", "AUTHORIZED"]),
        ne(actions.executionStatus, "FAILED"),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
