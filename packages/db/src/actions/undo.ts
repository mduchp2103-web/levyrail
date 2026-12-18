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
 * identified the post (`checks.post_id` true) and given its `modified_gmt`, `status` and content
 * hash; a pass is not needed (a verification FAILED for a changed title still names the post and
 * its time, §2.2). Missing evidence, a read that failed (`read_failed`, `incomplete_readback`) or
 * that named another post is no known target: null, which the caller answers `no_known_target`.
 * Only the action of `orgId` is read (the credential's org, §2.1), and the row must be of the
 * same action and org as the event. Run inside `withOrg`.
 */
export async function readUndoTarget(
  tx: Db,
  orgId: string,
  actionId: string,
): Promise<UndoTarget | null> {
  const r: unknown = await tx.execute(
    sql`select v.evidence
          from (select e.org_id, e.action_id, e.data
                  from action_events e
                 where e.org_id = ${orgId}::uuid and e.action_id = ${actionId}::uuid
                   and e.axis = 'verification'
                 order by e.seq desc
                 limit 1) e
          join verification_results v
            on v.org_id = e.org_id and v.action_id = e.action_id and v."check" = 'rest_readback'
           and v.id::text in (select jsonb_array_elements_text(e.data->'results'))
         order by v.checked_at desc, v.id
         limit 1`,
  );
  const ev = (r as { rows: { evidence: unknown }[] }).rows[0]?.evidence;
  if (typeof ev !== "object" || ev === null) return null;
  const e = ev as Record<string, unknown>;
  const checks = e["checks"];
  if (typeof checks !== "object" || checks === null) return null;
  if ((checks as Record<string, unknown>)["post_id"] !== true) return null;
  const status = text(e["status"]);
  const modifiedGmt = text(e["modified_gmt"]);
  const contentHash = text(e["content_hash"]);
  if (status === null || modifiedGmt === null || contentHash === null) return null;
  return { status, modifiedGmt, contentHash };
}
