import {
  AnchorBatchTooLargeToSend,
  AnchorDbError,
  type AnchorJob,
  AnchorRefused,
  type Db,
  anchorBatchInput,
  deferAnchorJob,
  enqueueAnchorTimestamp,
  recordAnchorBatch,
} from "@levyrail/db";
import { buildAnchorTree } from "./anchor-tree.js";

/**
 * The build job (ADR-023 §3, §6.1): read `anchor_batch_input`, build the tree (§2.2), and hand it
 * to `record_anchor_batch`, which rebuilds every leaf and path before it stores anything. Missed
 * days are built one batch per day, oldest first, under the same claim, until the input is empty.
 * One tree holds the day's leaves of every kind (receipt and verification signatures, 0180), and
 * each leaf is sent with its kind.
 *
 * - **Nothing to build** (the input is empty): the job is deferred to the next 00:15 UTC. This is
 *   the same outcome as §6.1's "finish when today's batch exists": `queue_anchor_build` would then
 *   queue the build due at that same time, and a job is never finished on a day with no batch,
 *   where it would come back due at once.
 * - **Above the cap** (`anchor_batch_too_large`, or a tree too large to serialise): an alert, and
 *   the job is deferred by 1 hour.
 *   Nothing moves to a later label; a person decides (§2.3).
 * - **Refused** (`anchor_batch_mismatch`, e.g. an org erased between the read and the record, or
 *   `LRE01`, an erasure still in flight):
 *   nothing was stored; the job reads again once. A second refusal of the same day raises an alert
 *   and defers the job by 1 hour (§3).
 * - **Any other error** is thrown: the claim lapses and the job runs again from a fresh read. A
 *   record whose outcome is unknown needs no reconciliation by call: a stored batch's signatures
 *   are no longer eligible, so the next read starts after it, and the same tree is never sent
 *   again (rule 5).
 * - **Times:** a retry never lands between 00:00 and 00:15 UTC (§3's grace), and the next build
 *   time keeps a minute's margin over the worker's clock (the database checks it against its own).
 * - **Timestamp** (ADR-035 §4 Jobs): with `timestamps`, each batch's `anchor_timestamp` job is
 *   enqueued in one transaction with `record_anchor_batch`, so both commit or neither.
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
  /** `LEVYRAIL_TSA_URL` is set: enqueue each batch's timestamp job with it (ADR-035 §4). */
  readonly timestamps?: boolean;
  /** Fixed lines only: counts, the cut and the reason; never a JWS, a salt or a claim token. */
  readonly log: (line: string) => void;
}

export type AnchorBuildOutcome =
  "built" | "nothing_to_build" | "deferred_too_large" | "deferred_mismatch" | "lease_short";

/** How long the job waits after a cap or a second refusal (§3, §6.1). */
export const ANCHOR_BUILD_RETRY_MS = 3_600_000;

/** The margin a deferral keeps ahead of the worker's clock, for a database clock slightly ahead. */
export const CLOCK_MARGIN_MS = 60_000;

/**
 * The first 00:15 UTC at least `CLOCK_MARGIN_MS` after `now`. `defer_anchor_job` refuses a time
 * not after the database's clock, so a worker clock a little behind must never give today's 00:15
 * at 00:15 itself.
 */
export function nextBuildTime(now: Date): Date {
  const t = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 15);
  return new Date(t >= now.getTime() + CLOCK_MARGIN_MS ? t : t + 86_400_000);
}

/** A retry time never between 00:00 and 00:15 UTC, the grace before a cut is built (§3). */
export function retryTime(now: Date, ms: number): Date {
  const at = new Date(now.getTime() + ms);
  const grace = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), 0, 15);
  return at.getTime() < grace ? new Date(grace) : at;
}

export async function runAnchorBuild(
  db: Db,
  deps: AnchorBuildDeps,
  job: AnchorJob,
  now: () => Date,
): Promise<AnchorBuildOutcome> {
  if (job.kind !== "anchor_build") throw new Error("runAnchorBuild: not an anchor_build job");
  const claim = { jobId: job.jobId, claimToken: job.claimToken };
  const later = (ms: number) => retryTime(now(), ms);
  const tooLarge = async (): Promise<AnchorBuildOutcome> => {
    deps.log("anchor_alert reason=anchor_batch_too_large");
    await deferAnchorJob(db, claim, later(ANCHOR_BUILD_RETRY_MS));
    return "deferred_too_large";
  };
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
      const batch = {
        cutAt,
        treeSize: tree.treeSize,
        root: tree.root,
        leaves: tree.leaves,
        chains: deps.chains,
      };
      if (deps.timestamps === true) {
        await db.transaction(async (tx) => {
          await enqueueAnchorTimestamp(tx, claim, await recordAnchorBatch(tx, claim, batch));
        });
      } else {
        await recordAnchorBatch(db, claim, batch);
      }
    } catch (err) {
      // An erasure in flight (LRE01) stores nothing either, and is handled as a refusal (§6.1).
      const erasing = err instanceof AnchorDbError && err.code === "LRE01";
      // A tree too large to hand over as one JSON value (a string past the engine's limit, well
      // under the 2^20 cap): nothing was sent; handled as the cap is. Only the serialisation step
      // raises this; any other RangeError is thrown like any other error.
      if (err instanceof AnchorBatchTooLargeToSend) return tooLarge();
      if (!(err instanceof AnchorRefused) && !erasing) throw err;
      if (err instanceof AnchorRefused && err.refusal === "anchor_batch_too_large")
        return tooLarge();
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
    // The second refusal counts per day: a day built after one refusal starts the next day afresh.
    refused = 0;
    deps.log(
      `anchor_batch_built cut=${cutAt.toISOString()} leaves=${String(tree.leaves.length)} tree_size=${String(tree.treeSize)}`,
    );
  }
}
