import {
  type CmsReader,
  cmsContentHash,
  cmsPublishSnapshot,
  jcsSha256,
  normalizeText,
} from "@levyrail/contracts";
import { uuidv7 } from "@levyrail/contracts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { actionSnapshots, actions, cmsDrafts, cmsSites, workflows } from "../schema.js";
import { ActionError } from "./errors.js";
import type { AgentPrincipal } from "./principals.js";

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
}

export interface ProposedAction {
  readonly actionId: string;
  readonly snapshotHash: string;
  readonly created: boolean;
}

/**
 * Proposes `cms.publish_post` for the workflow's draft (blueprint §3 step 3). Reads the draft
 * through the CMS port (it must still be a draft), records its version and freezes a normalised
 * snapshot of the content to publish. Idempotent on (org, agent, key): the fingerprint covers
 * the stable input only (type, workflow, title, content), not ids or expiry the server sets.
 * Run inside `withOrg`.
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
    return { actionId: a.id, snapshotHash: a.snapshotHash, created: false };
  };
  const before = await replay();
  if (before !== undefined) return before;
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
  try {
    await db.transaction(async (tx) => {
      await tx.insert(actions).values({
        id,
        orgId: principal.orgId,
        workflowId: w.w.id,
        type: "cms.publish_post",
        agentId: principal.agentId,
        idempotencyKey: input.idempotencyKey,
        fingerprint,
        siteId: w.w.siteId,
        postId: w.postId,
        draftVersion: draft.version,
        sourceDraftDigest: cmsContentHash(draft.title, draft.content),
        snapshotSchema: snapshot.schema,
        snapshotHash: hash,
        expiresAt: input.expiresAt,
      });
      await tx.insert(actionSnapshots).values({
        orgId: principal.orgId,
        actionId: id,
        schemaVersion: snapshot.schema,
        content: snapshot,
        hash,
      });
    });
  } catch (e) {
    const again = await replay();
    if (again !== undefined) return again;
    throw e;
  }
  return { actionId: id, snapshotHash: hash, created: true };
}
