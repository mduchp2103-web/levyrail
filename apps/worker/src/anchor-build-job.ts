import {
  AnchorDbError,
  type AnchorJob,
  AnchorRefused,
  type Db,
  anchorBatchInput,
  deferAnchorJob,
  recordAnchorBatch,
} from "@levyrail/db";
import { buildAnchorTree } from "./anchor-tree.js";

/**
 * The build job (ADR-023 §3, §6.1): read `anchor_batch_input`, build the tree (§2.2), and hand it
 * to `record_anchor_batch`, which rebuilds every leaf and path before it stores anything. Missed
 * days are built one batch per day, oldest first, under the same claim, until the input is empty.
 *
 * - **Nothing to build** (the input is empty): the job is deferred to the next 00:15 UTC. This is
 *   the same outcome as §6.1's "finish when today's batch exists": `queue_anchor_build` would then
 *   queue the build due at that same time, and a job is never finished on a day with no batch,
 *   where it would come back due at once.
 * - **Above the cap** (`anchor_batch_too_large`): an alert, and the job is deferred by 1 hour.
 *   Nothing moves to a later label; a person decides (§2.3).
 * - **Refused** (`anchor_batch_mismatch`, e.g. an org erased between the read and the record, or
 *   `LRE01`, an erasure still in flight):
 *   nothing was stored; the job reads again once. A second refusal in the same run raises an alert
 *   and defers the job by 1 hour (§3).
 * - **Any other error** is thrown: the claim lapses and the job runs again from a fresh read. A
 *   record whose outcome is unknown needs no reconciliation by call: a stored batch's signatures
 *   are no longer eligible, so the next read starts after it, and the same tree is never sent
 *   again (rule 5).
 * - **Lease:** a new day starts only while the job budget fits in the lease; otherwise the run
 *   stops and the job is handed out again when its lease ends.
 */
export interface AnchorBuildDeps {
  /** The configured chains (`LEVYRAIL_ANCHOR_CHAINS`, §3), CAIP-2, at least one, no repeat. */
  readonly chains: readonly string[];
  /** Fresh CSPRNG bytes; tests only replace it to make a tree repeatable. */
  readonly random?: (n: number) => Uint8Array;
  /** How long one day's build may take (read and record); a day starts only if it fits the lease. */
  readonly dayBudgetMs: number;
  /** Fixed lines only: counts, the cut and the reason; never a JWS, a salt or a claim token. */
  readonly log: (line: string) => void;
}

export type AnchorBuildOutcome =
  "built" | "nothing_to_build" | "deferred_too_large" | "deferred_mismatch" | "lease_short";

/** How long the job waits after a cap or a second refusal (§3, §6.1). */
export const ANCHOR_BUILD_RETRY_MS = 3_600_000;

/** The next 00:15 UTC strictly after `now`. */
export function nextBuildTime(now: Date): Date {
  const t = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 15);
  return new Date(t > now.getTime() ? t : t + 86_400_000);
}

export async function runAnchorBuild(
  db: Db,
  deps: AnchorBuildDeps,
  job: AnchorJob,
  now: () => Date,
): Promise<AnchorBuildOutcome> {
  if (job.kind !== "anchor_build") throw new Error("runAnchorBuild: not an anchor_build job");
  const claim = { jobId: job.jobId, claimToken: job.claimToken };
  const later = (ms: number) => new Date(now().getTime() + ms);
  let built = 0;
  let refused = 0;
  for (;;) {
    if (now().getTime() + deps.dayBudgetMs > job.leaseUntil.getTime()) {
      deps.log(`anchor_build_lease_short built=${String(built)}`);
      return "lease_short";
    }
    let tree: ReturnType<typeof buildAnchorTree>;
    let cutAt: Date;
    try {
      const input = await anchorBatchInput(db, claim);
      if (input === null) {
        await deferAnchorJob(db, claim, nextBuildTime(now()));
        return built > 0 ? "built" : "nothing_to_build";
      }
      cutAt = input.cutAt;
      tree = buildAnchorTree(input.rows, deps.random);
      await recordAnchorBatch(db, claim, {
        cutAt,
        treeSize: tree.treeSize,
        root: tree.root,
        leaves: tree.leaves,
        chains: deps.chains,
      });
    } catch (err) {
      // An erasure in flight (LRE01) stores nothing either, and is handled as a refusal (§6.1).
      const erasing = err instanceof AnchorDbError && err.code === "LRE01";
      if (!(err instanceof AnchorRefused) && !erasing) throw err;
      if (err instanceof AnchorRefused && err.refusal === "anchor_batch_too_large") {
        deps.log("anchor_alert reason=anchor_batch_too_large");
        await deferAnchorJob(db, claim, later(ANCHOR_BUILD_RETRY_MS));
        return "deferred_too_large";
      }
      if (err instanceof AnchorRefused && err.refusal !== "anchor_batch_mismatch") throw err;
      refused += 1;
      if (refused >= 2) {
        deps.log("anchor_alert reason=anchor_batch_mismatch");
        await deferAnchorJob(db, claim, later(ANCHOR_BUILD_RETRY_MS));
        return "deferred_mismatch";
      }
      continue;
    }
    built += 1;
    deps.log(
      `anchor_batch_built cut=${cutAt.toISOString()} leaves=${String(tree.leaves.length)} tree_size=${String(tree.treeSize)}`,
    );
  }
}
