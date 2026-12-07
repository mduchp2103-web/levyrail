// VAT information on the receipt (ADR-012 §2.3 to §2.5; docs/debut/f7-vat-spec.md): the calls of
// migration 0063. The block is made by the pure package from the facts of the snapshot; nothing
// here decides a treatment, and nothing here calls VIES (the worker does, and stores the answer).
import type { VatFacts } from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import type { VAT_CHECK_RESULTS } from "../schema.js";

export type VatCheckResult = (typeof VAT_CHECK_RESULTS)[number];

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

/** A stored version of the block of an action. */
export interface VatBlockVersion {
  readonly version: number;
  /** The `VatInfo` of the contract, as stored. */
  readonly block: Record<string, unknown>;
}

/** What the worker's `vat.info` job loads. */
export interface VatJob {
  /** `levyrail.vat_facts.v1`, from the snapshot the approval was bound to. */
  readonly facts: VatFacts;
  /** The settlement time on the database clock: the `asOf` of every version. */
  readonly asOf: Date;
  readonly latest: (VatBlockVersion & { readonly ratesSnapshotId: string }) | null;
  /** VIES attempts stored so far. */
  readonly attempts: number;
}

interface BlockRow {
  version: number | null;
  block: Record<string, unknown> | null;
  rates_snapshot_id: string | null;
}

/**
 * The VAT facts and stored state of a settled action of the session's org (`withOrg`); null when
 * the action states no VAT facts, has not settled, or is not this tenant's.
 */
export async function readVatJob(tx: Db, actionId: string): Promise<VatJob | null> {
  const [r] = await rowsOf<
    BlockRow & { facts: VatFacts; as_of: Date | string | null; attempts: number }
  >(
    tx,
    sql`select s.content -> 'vat' as facts, vat_as_of(s.action_id) as as_of,
               b.version, b.block, b.rates_snapshot_id,
               (select count(*)::int from vat_checks c where c.action_id = s.action_id) as attempts
          from action_snapshots s
          left join lateral (select x.version, x.block, x.rates_snapshot_id from vat_info_blocks x
                              where x.action_id = s.action_id order by x.version desc limit 1) b on true
         where s.action_id = ${actionId}::uuid and s.org_id = app_current_org_id()
           and s.content ? 'vat'`,
  );
  if (r === undefined || r.as_of === null) return null;
  return {
    facts: r.facts,
    asOf: new Date(r.as_of),
    latest:
      r.version === null || r.block === null || r.rates_snapshot_id === null
        ? null
        : { version: r.version, block: r.block, ratesSnapshotId: r.rates_snapshot_id },
    attempts: r.attempts,
  };
}

export interface StoreVatInfoInput {
  /** The claimed `vat.info` job and its claim token (fencing, ADR-001a §2). */
  readonly jobId: string;
  readonly claimToken: string;
  readonly actionId: string;
  /** The VIES attempt of this run, or null when VIES was not asked. */
  readonly check: {
    readonly result: VatCheckResult;
    readonly checkedAt: Date;
    /** Null for a check without a requester. */
    readonly consultationNumber: string | null;
  } | null;
  readonly block: Record<string, unknown>;
  readonly ratesSnapshotId: string;
  /** Queue the job again at this time (VIES was unavailable); ignored past 48 hours after `asOf`. */
  readonly retryAfter: Date | null;
}

/**
 * `vat_info_store()`: in the caller's transaction (`withOrg`) the check row, the next version of
 * the block when it differs from the latest one, the end of the job and its retry. `version` is
 * null when the block did not change. Raises when the claim is not live; nothing is written then.
 */
export async function storeVatInfo(
  tx: Db,
  input: StoreVatInfoInput,
): Promise<{ version: number | null; requeued: boolean }> {
  const [r] = await rowsOf<{ version: number | null; requeued: boolean }>(
    tx,
    sql`select version, requeued from vat_info_store(${input.jobId}::uuid, ${input.claimToken}::uuid,
          ${input.actionId}::uuid, ${input.check?.result ?? null},
          ${input.check?.checkedAt.toISOString() ?? null}::timestamptz,
          ${input.check?.consultationNumber ?? null}, ${JSON.stringify(input.block)}::jsonb,
          ${input.ratesSnapshotId}, ${input.retryAfter?.toISOString() ?? null}::timestamptz)`,
  );
  if (r === undefined) throw new Error("vat_info_store returned no row");
  return { version: r.version, requeued: r.requeued };
}

/** `receipt.vat` (ADR-012 §2.5): pending is never a result. */
export type VatReceipt =
  | { readonly status: "pending" }
  | (VatBlockVersion & { readonly asOf: Date; readonly ratesSnapshotId: string });

/**
 * What the receipt of an action of the session's org shows (`withOrg`): null when the action
 * states no VAT facts or has not settled, `pending` between settlement and version 1, otherwise
 * the highest version. A receipt read twice shows the same block until a new version is stored.
 */
export async function readVatReceipt(tx: Db, actionId: string): Promise<VatReceipt | null> {
  const [r] = await rowsOf<BlockRow & { as_of: Date | string | null }>(
    tx,
    sql`select vat_as_of(s.action_id) as as_of, b.version, b.block, b.rates_snapshot_id
          from action_snapshots s
          left join lateral (select x.version, x.block, x.rates_snapshot_id from vat_info_blocks x
                              where x.action_id = s.action_id order by x.version desc limit 1) b on true
         where s.action_id = ${actionId}::uuid and s.org_id = app_current_org_id()
           and s.content ? 'vat'`,
  );
  if (r === undefined || r.as_of === null) return null;
  if (r.version === null || r.block === null || r.rates_snapshot_id === null)
    return { status: "pending" };
  return {
    version: r.version,
    block: r.block,
    asOf: new Date(r.as_of),
    ratesSnapshotId: r.rates_snapshot_id,
  };
}
