import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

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
