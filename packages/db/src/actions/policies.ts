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
