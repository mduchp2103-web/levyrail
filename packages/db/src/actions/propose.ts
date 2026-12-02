import {
  type CmsReader,
  cmsContentHash,
  cmsPublishSnapshot,
  jcsSha256,
  normalizeText,
} from "@levyrail/contracts";
import { uuidv7 } from "@levyrail/contracts";
import {
  type ActionTarget,
  type PolicyDecision,
  type PolicyResult,
  evaluatePolicy,
} from "@levyrail/actions-core";
import { and, eq, sql } from "drizzle-orm";
import { takeActionQuota } from "../api/limits.js";
import type { Db } from "../db.js";
import { actionSnapshots, actions, cmsDrafts, cmsSites, jobs, workflows } from "../schema.js";
import { ActionError } from "./errors.js";
import { KillSwitchActive, killSwitchCovers } from "./kill-switch.js";
import { latestPolicyVersion } from "./policies.js";
import type { AgentPrincipal } from "./principals.js";
import { transition } from "./transitions.js";

export interface ProposeInput {
  readonly idempotencyKey: string;
  readonly workflowId: string;
  readonly title: string;
  readonly content: string;
  /** When the approval offer ends. */
  readonly expiresAt: Date;
  /**
   * Latest allowed `expiresAt` for a NEW proposal (the API passes now + 7 days). Checked only
   * after the replay lookup, so a replay answers with the original action whatever it sends.
   */
  readonly maxExpiresAt?: Date;
  /**
   * Refuse a NEW proposal with `KillSwitchActive` when a kill switch covers the org, the key or
   * the system (ADR-008 §2.5, api-spec §4.6). The route sets it. It is off by default only
   * because the dispatch tests (`apps/worker/test/kill-switch.pg.test.ts`) make actions under a
   * switch on purpose, to show that dispatch stops; what stops an action either way is the
   * attempt insert and `claim_jobs` (spec §5.1), not this early refusal.
   */
  readonly refuseUnderKillSwitch?: boolean;
  /**
   * The org's daily action quota (ADR-005 §2.10): at most this many actions created per UTC day.
   * One unit is taken with the action row, in the same nested transaction, so a replay, a raced
   * replay and a refused proposal cost nothing. Omitted: no quota is applied (callers that are
   * not the API's propose route, e.g. fixtures).
   */
  readonly dailyActionLimit?: number;
  /**
   * The API key that proposed (from the credential, never the body): stored on the action so a
   * kill switch of that key can stop its work (ADR-008 §2.5). A key of another org is refused
   * by the database. Null or absent: no key (a session, a script).
   */
  readonly apiKeyId?: string | null;
}

export interface ProposedAction {
  readonly actionId: string;
  readonly snapshotHash: string;
  readonly created: boolean;
  /**
   * What the org's policy decided when the action was created (ADR-008 §2.2). `DENY` is not an
   * error: the action exists, is DENIED and closed. A replay returns the stored decision.
   */
  readonly decision: PolicyDecision;
}

/** Thrown inside the propose savepoint when the insert named a version that is no longer current. */
class PolicyMoved extends Error {}

/** `check_action_policy_current` (0031) refused the insert: a newer version was published. */
function isStalePolicy(e: unknown): boolean {
  for (let x: unknown = e; x instanceof Error; x = x.cause)
    if (
      (x as { code?: unknown }).code === "23514" &&
      x.message.includes("policy_version is not the current policy version")
    )
      return true;
  return false;
}

/**
 * The target a policy sees for a managed CMS action: the stored site's base URL
 * (spec-policy-wiring §2, §6.1), never a request field. A base URL that does not parse gives
 * `null`: every target condition is then read against the caller.
 */
function siteTarget(baseUrl: string): ActionTarget | null {
  try {
    return { host: new URL(baseUrl).host, url: baseUrl };
  } catch {
    return null;
  }
}

/**
 * Proposes `cms.publish_post` for the workflow's draft (blueprint §3 step 3). Reads the draft
 * through the CMS port (it must still be a draft), records its version and freezes a normalised
 * snapshot of the content to publish. Idempotent on (org, agent, key): the fingerprint covers
 * the stable input only (type, workflow, title, content), not ids or expiry the server sets.
 *
 * The org's active policy decides the new action in the same transaction (A6.2,
 * docs/lev-012/spec-policy-wiring.md): REQUIRE_APPROVAL leaves it PENDING as before; ALLOW
 * writes the authorization and QUEUED events (actor system, source policy) and the dispatch
 * job an approval would write; DENY writes the DENIED event, which closes it. The policy clock
 * is the database's (`clock_timestamp()`). A version published between the read and the insert makes the code decide
 * again once; a second one is `policy_changed`.
 * Run inside `withOrg` (READ COMMITTED).
 */
export async function proposeAction(
  db: Db,
  cms: CmsReader,
  principal: AgentPrincipal,
  input: ProposeInput,
  now: Date,
): Promise<ProposedAction> {
  const fingerprint = jcsSha256({
    type: "cms.publish_post",
    workflow_id: input.workflowId,
    title: normalizeText(input.title),
    content: normalizeText(input.content),
  });
  const replay = async (): Promise<ProposedAction | undefined> => {
    const [a] = await db
      .select()
      .from(actions)
      .where(
        and(
          eq(actions.orgId, principal.orgId),
          eq(actions.agentId, principal.agentId),
          eq(actions.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (a === undefined) return undefined;
    if (a.fingerprint !== fingerprint)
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
  // A kill switch on this org, key or the system refuses a new proposal at once, with its scope
  // only (ADR-008 §2.5); a replay above is the stored answer and is not refused. Before the
  // input is looked at: the caller is told what stops it, not what is wrong with its request.
  if (input.refuseUnderKillSwitch === true) {
    const covering = await killSwitchCovers(db, principal.orgId, input.apiKeyId ?? null);
    if (covering !== null) throw new KillSwitchActive(covering);
  }
  if (input.expiresAt.getTime() <= now.getTime())
    throw new ActionError("expired", "expires_at must be in the future");
  if (input.maxExpiresAt !== undefined && input.expiresAt.getTime() > input.maxExpiresAt.getTime())
    throw new ActionError("expired", "expires_at is too far ahead");

  const [w] = await db
    .select({
      w: workflows,
      postId: cmsDrafts.postId,
      baseUrl: cmsSites.baseUrl,
      credentialRef: cmsSites.credentialRef,
    })
    .from(workflows)
    .innerJoin(cmsDrafts, eq(cmsDrafts.id, workflows.draftId))
    .innerJoin(cmsSites, eq(cmsSites.id, workflows.siteId))
    .where(
      // Exact org and agent in the lookup itself (api-spec §1.4): another agent's workflow is
      // simply not found.
      and(
        eq(workflows.orgId, principal.orgId),
        eq(workflows.agentId, principal.agentId),
        eq(workflows.id, input.workflowId),
      ),
    );
  if (w === undefined) throw new ActionError("not_found", "workflow not found");

  const draft = await cms.readPost(
    { id: w.w.siteId, baseUrl: w.baseUrl, credentialRef: w.credentialRef },
    w.postId,
  );
  if (draft.status !== "draft")
    throw new ActionError("draft_not_editable", `post ${w.postId} is ${draft.status}, not a draft`);
  const { snapshot, hash } = cmsPublishSnapshot({
    org_id: principal.orgId,
    agent_id: principal.agentId,
    site_id: w.w.siteId,
    post_id: w.postId,
    draft_version: draft.version,
    title: input.title,
    content: input.content,
    expires_at: input.expiresAt.toISOString(),
  });
  const id = uuidv7();
  const system = { kind: "system" } as const;
  /** One attempt, in its own savepoint: read the policy, decide, insert, apply the decision. */
  const attempt = (): Promise<PolicyResult> =>
    db.transaction(async (tx) => {
      const version = await latestPolicyVersion(tx, principal.orgId);
      // The policy clock is the database's at this moment (not the start of a transaction
      // that waited for the CMS read), never the API server's or a request field. Read as a
      // number: a timestamp's text depends on the session's DateStyle and TimeZone (#374).
      const clock: unknown = await tx.execute(
        sql`select (extract(epoch from clock_timestamp()) * 1000)::float8 as ms`,
      );
      const rows = Array.isArray(clock) ? clock : (clock as { rows: unknown[] }).rows;
      const dbNow = new Date(Number((rows[0] as { ms: number | string }).ms));
      const result = evaluatePolicy(version?.document ?? null, {
        action_type: "cms.publish_post",
        estimate: { state: "not_applicable", note: "no_per_publish_fee" },
        target: siteTarget(w.baseUrl),
        now: dbNow,
      });
      // The first write of the savepoint, immediately before the insert (ADR-005 §2.10; packages/db/
      // src/api/limits.ts): the unit and the action row commit or roll back together, whatever the
      // decision (a DENY is created, so it counts).
      if (
        input.dailyActionLimit !== undefined &&
        !(await takeActionQuota(tx, input.dailyActionLimit))
      )
        throw new ActionError("quota_exceeded", "the daily action quota of this org is used up");
      try {
        await tx.insert(actions).values({
          id,
          orgId: principal.orgId,
          workflowId: w.w.id,
          type: "cms.publish_post",
          agentId: principal.agentId,
          apiKeyId: input.apiKeyId ?? null,
          idempotencyKey: input.idempotencyKey,
          fingerprint,
          policyVersion: version?.version ?? null,
          policyDecision: result.decision,
          // Every decision keeps the rules that matched (ADR-008 §2.2, #526): a REQUIRE_APPROVAL
          // writes no policy event, so this row is the only place that records them.
          policyMatchedRules: [...result.matched_rules],
          siteId: w.w.siteId,
          postId: w.postId,
          draftVersion: draft.version,
          sourceDraftDigest: cmsContentHash(draft.title, draft.content),
          snapshotSchema: snapshot.schema,
          snapshotHash: hash,
          expiresAt: input.expiresAt,
        });
      } catch (e) {
        if (isStalePolicy(e)) throw new PolicyMoved();
        throw e;
      }
      await tx.insert(actionSnapshots).values({
        orgId: principal.orgId,
        actionId: id,
        schemaVersion: snapshot.schema,
        content: snapshot,
        hash,
      });
      if (result.decision === "REQUIRE_APPROVAL") return result;
      const data = {
        policy_version: version?.version ?? null,
        decision: result.decision,
        matched_rules: [...result.matched_rules],
        reason: result.reason,
      };
      const first = (to: "AUTHORIZED" | "DENIED") =>
        transition(
          tx,
          principal.orgId,
          id,
          "authorization",
          "PENDING",
          to,
          system,
          "policy",
          now,
          null,
          data,
        );
      if (result.decision === "DENY") {
        await first("DENIED");
        return result;
      }
      await first("AUTHORIZED");
      await transition(
        tx,
        principal.orgId,
        id,
        "execution",
        "NOT_STARTED",
        "QUEUED",
        system,
        "policy",
        now,
      );
      await tx
        .insert(jobs)
        .values({ orgId: principal.orgId, kind: "dispatch", actionId: id, runAfter: now });
      return result;
    });
  let result: PolicyResult;
  try {
    try {
      result = await attempt();
    } catch (e) {
      if (!(e instanceof PolicyMoved)) throw e;
      // Decided again, once, under the version that is current now; never the older one.
      result = await attempt();
    }
  } catch (e) {
    // A concurrent proposal with the same key may have committed meanwhile: that is the answer.
    const again = await replay();
    if (again !== undefined) return again;
    if (e instanceof PolicyMoved)
      throw new ActionError("policy_changed", "the policy changed during the proposal; try again");
    throw e;
  }
  return { actionId: id, snapshotHash: hash, created: true, decision: result.decision };
}
