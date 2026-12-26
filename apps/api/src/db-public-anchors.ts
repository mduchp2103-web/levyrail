// The reader of the public roots (ADR-035 §6.1) over `public_anchor_periods(before, limit)`, the
// one SECURITY DEFINER function that reads the global anchor tables for the API role (migration
// 0188). It runs with no org in the session: its output is public columns only (the day's root, tree
// size, chain records, timestamp and token), never a leaf, salt, path, batch id or tenant row.
// The token (up to 16 KiB a day) is selected only for a `.tst` file; any other call gets `null`.
import { sql } from "drizzle-orm";
import type { Db } from "@levyrail/db";
import type { PublicAnchorRow, PublicAnchorsReader } from "./routes/public-anchors.js";

/** The one query: the token column is read for a `.tst` file only (exported for its test). */
export const publicAnchorsQuery = (before: string | null, limit: number, withToken: boolean) =>
  sql`select period, tree_size, root, chains, stamp, ${withToken ? sql`token` : sql`null::bytea as token`}
        from public_anchor_periods(${before}::date, ${limit}::integer)`;

export function dbPublicAnchors(db: Db): PublicAnchorsReader {
  return {
    days: async (before, limit, withToken) => {
      const result: unknown = await db.execute(publicAnchorsQuery(before, limit, withToken));
      return (
        Array.isArray(result) ? result : (result as { rows: unknown[] }).rows
      ) as PublicAnchorRow[];
    },
  };
}
