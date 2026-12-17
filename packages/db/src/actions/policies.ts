import { desc, eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { policies } from "../schema.js";

export interface PolicyVersion {
  readonly id: string;
  readonly orgId: string;
  readonly version: number;
  readonly document: unknown;
  readonly documentHash: string;
  readonly createdByUserId: string;
  readonly createdAt: Date;
}

/**
 * Stores a new immutable version of an org's policy (ADR-008 §2.1). Run under `withOrg(orgId)`:
 * a tenant writes only its own org's policy. The database assigns the version (1, 2, … per org)
 * and refuses an author who is not a user of exactly this org. `documentHash` is the hex SHA-256
 * of the canonical document, computed by the caller after it validated the document.
 * READ COMMITTED only (`withOrg`): under REPEATABLE READ a concurrent publish raises 40001.
 * From the commit on, every new action of the org must name this version.
 */
export async function insertPolicyVersion(
  tx: Db,
  input: {
    readonly orgId: string;
    readonly document: Record<string, unknown>;
    readonly documentHash: string;
    readonly createdByUserId: string;
  },
): Promise<PolicyVersion> {
  const [row] = await tx
    .insert(policies)
    .values({
      orgId: input.orgId,
      document: input.document,
      documentHash: input.documentHash,
      createdByUserId: input.createdByUserId,
    })
    .returning();
  if (row === undefined) throw new Error("policy insert returned no row");
  return row;
}

/**
 * The publish was not made from the active version (ADR-026 §2.5): an integer that is not the
 * org's active version, an integer for an org with no policy, or `null` for an org that has one.
 * Nothing was written and no version number was used. The route answers
 * `409 policy_version_conflict`. A `40001` or `40P01` is never turned into this error: it does not
 * say the policy changed (AC-V12).
 */
export class PolicyVersionConflict extends Error {
  override readonly name = "PolicyVersionConflict";
  constructor() {
    super("policy_version_conflict");
  }
}

/**
 * {@link insertPolicyVersion} for a publish made from `ifVersion`, the active version the person
 * saw (`null`: the org had no policy). Run under `withOrg(orgId)`, READ COMMITTED.
 *
 * The check is made after the insert, in the same transaction: the insert returns the version the
 * trigger stamped (migration 0031) while it holds the org's `policy_heads` row lock until the
 * commit, so a concurrent publish waits and stamps the next number. The version before this
 * insert is `stamped - 1`. A difference throws {@link PolicyVersionConflict}, which rolls back the
 * row and the increment of the caller's transaction. A check made before the insert would read
 * the version before that lock, and two saves made from one version could both pass.
 *
 * The caller must let the error leave `withOrg`: a route that caught it inside the transaction
 * and returned would commit the row and the increment.
 */
export async function insertPolicyVersionIf(
  tx: Db,
  input: {
    readonly orgId: string;
    readonly document: Record<string, unknown>;
    readonly documentHash: string;
    readonly createdByUserId: string;
    readonly ifVersion: number | null;
  },
): Promise<PolicyVersion> {
  const { ifVersion, ...row } = input;
  // Default deny: only what the contract allows (an integer of 1 or more, or null).
  if (ifVersion !== null && !(Number.isInteger(ifVersion) && ifVersion >= 1))
    throw new RangeError("ifVersion must be an integer of 1 or more, or null");
  const inserted = await insertPolicyVersion(tx, row);
  if (inserted.version - 1 !== (ifVersion ?? 0)) throw new PolicyVersionConflict();
  return inserted;
}

/** The newest version of an org's policy, or null when the org has none (→ REQUIRE_APPROVAL). */
export async function latestPolicyVersion(tx: Db, orgId: string): Promise<PolicyVersion | null> {
  const [row] = await tx
    .select()
    .from(policies)
    .where(eq(policies.orgId, orgId))
    .orderBy(desc(policies.version))
    .limit(1);
  return row ?? null;
}
