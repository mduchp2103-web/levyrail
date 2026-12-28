import { type AdapterRegistry, type AnySnapshot } from "@levyrail/actions-core";
import type { CmsReader } from "@levyrail/contracts";
import {
  type CheckOutcome,
  type ClaimedJob,
  type Db,
  actionSnapshots,
  actions,
  cmsSites,
  endVerifyOfErased,
  endVerifyUnplanned,
  publishAttempts,
  recordVerification,
  withOrg,
} from "@levyrail/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { type CmsFor, cmsOfJob } from "../credentials.js";
import { checkConnector } from "./connector-check.js";
import { type ConnectorReadDeps, connectorReadPort } from "./connector-read.js";
import { checkHttp } from "./http-check.js";
import { type PublicCheckOptions, checkPublicPage } from "./public.js";
import { restReadback } from "./rest.js";
import { undoReadback } from "./undo-readback.js";

export interface VerifyDeps {
  readonly db: Db;
  readonly reader: CmsReader;
  /** The job's own CMS client (#1234); without it (tests) `reader` is used. */
  readonly cmsFor?: CmsFor;
  readonly now: () => Date;
  /** Allowed hosts are the site's own host; the rest comes from the worker configuration. */
  readonly publicCheck: Omit<PublicCheckOptions, "allowedHosts">;
  /** Resolves the adapter of a generic action; without it only `cms_post` actions are verified. */
  readonly registry?: AdapterRegistry;
  /**
   * The key of the connector secrets (F1 spec §5a). Without it a `connector_read` check still
   * runs and ends `unknown` / `no_credential`.
   */
  readonly connector?:
    Pick<ConnectorReadDeps, "key" | "devPort" | "google" | "discord" | "teams" | "log"> | undefined;
}

/** The `connector_read` port of one job: the org is the job's own. */
export const connectorPortFor = (
  deps: Pick<VerifyDeps, "db" | "publicCheck" | "connector">,
  orgId: string,
) =>
  connectorReadPort(
    {
      db: deps.db,
      key: deps.connector?.key ?? null,
      read: deps.publicCheck,
      ...(deps.connector?.devPort === undefined ? {} : { devPort: deps.connector.devPort }),
      ...(deps.connector?.google === undefined ? {} : { google: deps.connector.google }),
      ...(deps.connector?.discord === undefined ? {} : { discord: deps.connector.discord }),
      ...(deps.connector?.teams === undefined ? {} : { teams: deps.connector.teams }),
      ...(deps.connector?.log === undefined ? {} : { log: deps.connector.log }),
    },
    orgId,
  );

/**
 * The verify job (LEV-003 spec §1.3): V1 and V2 read with no transaction open, V3 records both
 * checks and the verification event in one transaction. Read-only towards the CMS: there is no
 * writer here, so a retry can never publish. Execution is not touched.
 */
export async function runVerify(deps: VerifyDeps, job: ClaimedJob) {
  const [kind] = await withOrg(deps.db, job.orgId, (tx) =>
    tx
      .select({
        targetKind: actions.targetKind,
        type: actions.type,
        erased: sql<boolean>`exists (select 1 from org_content_erasures e where e.org_id = ${actions.orgId})`,
      })
      .from(actions)
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId))),
  );
  // Erased content is not verified (ADR-010 §2.4 point 1): no read, no result, the job ends.
  if (kind?.erased === true) {
    const ended = await withOrg(deps.db, job.orgId, (tx) => endVerifyOfErased(tx, job, deps.now()));
    if (ended !== false) return ended === true ? ("skipped" as const) : ended;
  }
  if (kind?.targetKind === "generic") return runGenericVerify(deps, job);
  if (kind?.type === "cms.unpublish_post") return runUndoVerify(deps, job);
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
  // A credential that cannot be resolved makes the read-back fail (`read_failed`), never a pass.
  const { reader } = await cmsOfJob(deps, job.orgId, site);
  const rest = await restReadback(reader, site, t.postId, snap, deps.now);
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

/**
 * The verify job of an undo (ADR-020 §3.2, §6 item 2a): one `rest_readback` judged as a draft
 * after the undo's token, the only check of its stored plan (`planned_checks`, set at propose).
 * The post, the expected hash and the token come from this action's own rows under its org: the
 * approved snapshot's `target_state.content_hash` and the latest attempt's `started_at`. A row
 * without them is read as nothing to compare: `unknown`, never a pass.
 */
async function runUndoVerify(deps: VerifyDeps, job: ClaimedJob) {
  const [t] = await withOrg(deps.db, job.orgId, (tx) =>
    tx
      .select({
        postId: actions.postId,
        siteId: cmsSites.id,
        baseUrl: cmsSites.baseUrl,
        credentialRef: cmsSites.credentialRef,
        snapshot: actionSnapshots.content,
        token: publishAttempts.startedAt,
      })
      .from(actions)
      .innerJoin(cmsSites, eq(cmsSites.id, actions.siteId))
      .innerJoin(actionSnapshots, eq(actionSnapshots.actionId, actions.id))
      .leftJoin(
        publishAttempts,
        and(eq(publishAttempts.actionId, actions.id), eq(publishAttempts.orgId, actions.orgId)),
      )
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId)))
      .orderBy(desc(publishAttempts.attemptNo))
      .limit(1),
  );
  if (t?.postId == null) return "skipped" as const;
  const site = { id: t.siteId, baseUrl: t.baseUrl, credentialRef: t.credentialRef };
  const state = (t.snapshot as { target_state?: { content_hash?: unknown } } | null)?.target_state;
  const hash = state?.content_hash;
  const now = deps.now();
  const check: CheckOutcome =
    t.token === null || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)
      ? {
          check: "rest_readback",
          result: "unknown",
          evidence: { post_id: t.postId, fetched_at: now.toISOString(), error: "no_undo_target" },
          checkedAt: now,
        }
      : await undoReadback(
          (await cmsOfJob(deps, job.orgId, site)).reader,
          site,
          t.postId,
          hash,
          t.token,
          deps.now,
        );
  return withOrg(deps.db, job.orgId, (tx) => recordVerification(tx, job, [check], deps.now()));
}

/** F16-52: the claims after which a verify job whose plan changed ends (spans a deploy). */
export const UNPLANNED_END_CLAIMS = 5;

/**
 * F16-52, R7API-3: a verify job this build cannot run its stored plan for (the plan changed, the
 * action's type resolves to no adapter here, no registry, no row) is never read and never
 * recorded. During a rolling deploy another build may still run it, so the job is left for
 * UNPLANNED_END_CLAIMS claims; after that it ends, so it is not handed out again every lease
 * for ever. Verification stays as it is (NOT_CHECKED).
 */
async function endUnplanned(deps: VerifyDeps, job: ClaimedJob) {
  if (job.claims < UNPLANNED_END_CLAIMS) return "skipped" as const;
  const ended = await withOrg(deps.db, job.orgId, (tx) => endVerifyUnplanned(tx, job, deps.now()));
  return ended === true ? ("skipped" as const) : ended;
}

/**
 * The verify job of a generic action (docs/lev-013/spec.md §5): the checks are the adapter's
 * plan for the approved snapshot, read from this action's own row under its org — never from a
 * request or a job payload. Nothing is recorded unless that plan is exactly the plan stored at
 * propose (0034); a check this worker cannot run is stored as `unknown`, never as a pass.
 */
async function runGenericVerify(deps: VerifyDeps, job: ClaimedJob) {
  const [t] = await withOrg(deps.db, job.orgId, (tx) =>
    tx
      .select({
        type: actions.type,
        mode: actions.executionMode,
        planned: actions.plannedChecks,
        snapshot: actionSnapshots.content,
      })
      .from(actions)
      .innerJoin(actionSnapshots, eq(actionSnapshots.actionId, actions.id))
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId))),
  );
  if (t === undefined || deps.registry === undefined) return endUnplanned(deps, job);
  const adapter = deps.registry.resolve(t.type, t.mode === "managed" ? "managed" : "delegated");
  if ("refused" in adapter) return endUnplanned(deps, job);
  const plan = adapter.verification_plan(t.snapshot as AnySnapshot);
  const names = plan.map((c) => c.check);
  if (names.length === 0 || names.join(",") !== (t.planned ?? []).join(","))
    return endUnplanned(deps, job);
  const checks: CheckOutcome[] = [];
  for (const c of plan)
    checks.push(
      c.check === "http_check"
        ? await checkHttp(c.params, deps.publicCheck, deps.now)
        : c.check === "connector_read"
          ? await checkConnector(
              c.params,
              job.actionId,
              connectorPortFor(deps, job.orgId),
              deps.now,
            )
          : {
              check: c.check as CheckOutcome["check"],
              result: "unknown",
              evidence: { fetched_at: deps.now().toISOString(), error: "unsupported_check" },
              checkedAt: deps.now(),
            },
    );
  return withOrg(deps.db, job.orgId, (tx) => recordVerification(tx, job, checks, deps.now()));
}
