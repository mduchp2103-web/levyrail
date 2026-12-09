import { jcsSha256 } from "@levyrail/contracts";
import { uuidv7 } from "@levyrail/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { cmsDrafts, cmsSites, workflows } from "../schema.js";
import { ActionError, sandboxTypeUnsupported } from "./errors.js";
import type { AgentPrincipal } from "./principals.js";

export interface OpenedWorkflow {
  readonly workflowId: string;
  readonly draftId: string;
  readonly siteId: string;
  readonly postId: string;
  /** False when the same key and input replayed an existing workflow. */
  readonly created: boolean;
}

/**
 * Opens a workflow and hands it one free draft of the site (blueprint §3 step 1). Idempotent on
 * (org, agent, key): the same key with the same input returns the existing workflow; with other
 * input it is a conflict. No free draft → `no_draft_available`, before any model call.
 * A sandbox key opens none (ADR-014 §2.4): a workflow serves managed actions only and takes a
 * real draft of the site; refused before the replay lookup, which reads real workflows.
 * Run inside `withOrg(db, principal.orgId, …)`.
 */
export async function openWorkflow(
  db: Db,
  principal: AgentPrincipal,
  input: { readonly idempotencyKey: string; readonly siteId: string },
  now: Date,
): Promise<OpenedWorkflow> {
  if (principal.sandbox === true) throw sandboxTypeUnsupported();
  const fingerprint = jcsSha256({ site_id: input.siteId });
  const replay = async (): Promise<OpenedWorkflow | undefined> => {
    const [w] = await db
      .select({ w: workflows, postId: cmsDrafts.postId })
      .from(workflows)
      .innerJoin(cmsDrafts, eq(cmsDrafts.id, workflows.draftId))
      .where(
        and(
          eq(workflows.orgId, principal.orgId),
          eq(workflows.agentId, principal.agentId),
          eq(workflows.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (w === undefined) return undefined;
    if (w.w.fingerprint !== fingerprint)
      throw new ActionError(
        "idempotency_conflict",
        "this Idempotency-Key was used with another input",
      );
    return {
      workflowId: w.w.id,
      draftId: w.w.draftId,
      siteId: w.w.siteId,
      postId: w.postId,
      created: false,
    };
  };
  const before = await replay();
  if (before !== undefined) return before;
  const [site] = await db
    .select({ id: cmsSites.id })
    .from(cmsSites)
    .where(and(eq(cmsSites.orgId, principal.orgId), eq(cmsSites.id, input.siteId)));
  if (site === undefined) throw new ActionError("not_found", "site not found");
  const id = uuidv7();
  try {
    return await db.transaction(async (tx) => {
      const res: unknown = await tx.execute(
        sql`select assign_cms_draft(${site.id}::uuid, ${id}::uuid, ${now.toISOString()}::timestamptz) as d`,
      );
      const draftId = (res as { rows: { d: string | null }[] }).rows[0]?.d ?? null;
      if (draftId === null)
        throw new ActionError("no_draft_available", "the site has no free draft");
      await tx.insert(workflows).values({
        id,
        orgId: principal.orgId,
        agentId: principal.agentId,
        idempotencyKey: input.idempotencyKey,
        fingerprint,
        siteId: site.id,
        draftId,
      });
      const [d] = await tx
        .select({ postId: cmsDrafts.postId })
        .from(cmsDrafts)
        .where(eq(cmsDrafts.id, draftId));
      return { workflowId: id, draftId, siteId: site.id, postId: d?.postId ?? "", created: true };
    });
  } catch (e) {
    // A concurrent request with the same key won the unique constraint: answer as a replay.
    const again = await replay();
    if (again !== undefined) return again;
    throw e;
  }
}
