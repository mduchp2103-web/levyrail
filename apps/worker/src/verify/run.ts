import type { CmsReader } from "@levyrail/contracts";
import {
  type ClaimedJob,
  type Db,
  actionSnapshots,
  actions,
  cmsSites,
  recordVerification,
  withOrg,
} from "@levyrail/db";
import { and, eq } from "drizzle-orm";
import { type PublicCheckOptions, checkPublicPage } from "./public.js";
import { restReadback } from "./rest.js";

export interface VerifyDeps {
  readonly db: Db;
  readonly reader: CmsReader;
  readonly now: () => Date;
  /** Allowed hosts are the site's own host; the rest comes from the worker configuration. */
  readonly publicCheck: Omit<PublicCheckOptions, "allowedHosts">;
}

/**
 * The verify job (LEV-003 spec §1.3): V1 and V2 read with no transaction open, V3 records both
 * checks and the verification event in one transaction. Read-only towards the CMS: there is no
 * writer here, so a retry can never publish. Execution is not touched.
 */
export async function runVerify(deps: VerifyDeps, job: ClaimedJob) {
  const [t] = await withOrg(deps.db, job.orgId, (tx) =>
    tx
      .select({
        postId: actions.postId,
        siteId: cmsSites.id,
        baseUrl: cmsSites.baseUrl,
        credentialRef: cmsSites.credentialRef,
        snapshot: actionSnapshots.content,
      })
      .from(actions)
      .innerJoin(cmsSites, eq(cmsSites.id, actions.siteId))
      .innerJoin(actionSnapshots, eq(actionSnapshots.actionId, actions.id))
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId))),
  );
  // The inner join on cms_sites already leaves only cms_post actions (ADR-006 §2.7).
  if (t?.postId == null) return "skipped" as const;
  const site = { id: t.siteId, baseUrl: t.baseUrl, credentialRef: t.credentialRef };
  const snap = t.snapshot as { title: string; content: string };
  const rest = await restReadback(deps.reader, site, t.postId, snap, deps.now);
  const checks = [rest.outcome];
  if (rest.permalink !== null) {
    const host = new URL(t.baseUrl).hostname.toLowerCase();
    checks.push(
      await checkPublicPage(
        rest.permalink,
        { postId: t.postId, title: snap.title },
        { ...deps.publicCheck, allowedHosts: new Set([host]) },
        deps.now,
      ),
    );
  } else {
    // No trustworthy link from the read-back: the public check cannot run.
    checks.push({
      check: "public_url",
      result: "unknown",
      evidence: { fetched_at: deps.now().toISOString(), error: "no_link_from_readback" },
      checkedAt: deps.now(),
    });
  }
  return withOrg(deps.db, job.orgId, (tx) => recordVerification(tx, job, checks, deps.now()));
}
