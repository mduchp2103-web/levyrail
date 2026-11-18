import { jcsSha256 } from "@levyrail/contracts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { factsSnapshots } from "../schema.js";

/**
 * Stores the facts a quote was computed from. The hash is sha256 of the JCS (RFC 8785) form,
 * so the same content always has the same hash and is stored once (`duplicate` the second time).
 */
export async function saveFactsSnapshot(
  db: Db,
  orgId: string,
  content: unknown,
): Promise<{ status: "created" | "duplicate"; hash: string }> {
  const hash = jcsSha256(content);
  const [row] = await db
    .insert(factsSnapshots)
    .values({ orgId, hash, content })
    .onConflictDoNothing()
    .returning({ id: factsSnapshots.id });
  if (row !== undefined) return { status: "created", hash };
  const [found] = await db
    .select({ id: factsSnapshots.id })
    .from(factsSnapshots)
    .where(and(eq(factsSnapshots.orgId, orgId), eq(factsSnapshots.hash, hash)));
  if (found === undefined) throw new Error("facts snapshot conflict without a stored row");
  return { status: "duplicate", hash };
}
