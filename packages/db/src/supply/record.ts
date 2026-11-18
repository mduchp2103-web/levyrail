import { type SQL, and } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Db } from "../db.js";

export interface FieldConflict {
  readonly field: string;
  readonly existing: string;
  readonly received: string;
}

/** All conditions (a natural key). */
export function allOf(...conditions: SQL[]): SQL {
  const c = and(...conditions);
  if (c === undefined) throw new Error("a natural key needs at least one condition");
  return c;
}

/** Outcome of an idempotent write keyed by a natural key. */
export type RecordResult<Row> =
  | { readonly status: "created" | "duplicate"; readonly row: Row }
  | {
      readonly status: "conflict";
      readonly row: Row;
      readonly conflicts: readonly FieldConflict[];
    };

const show = (v: unknown): string => {
  if (v === undefined || v === null) return "null";
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return v;
  return stable(v);
};

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(",")}}`;
  }
  return typeof v === "bigint" ? `"${v.toString()}"` : JSON.stringify(v);
}

/** Fields the caller sent that differ from the stored row (ids and recorded_at are ignored). */
export function differences(
  existing: Record<string, unknown>,
  sent: Record<string, unknown>,
): FieldConflict[] {
  const out: FieldConflict[] = [];
  for (const [field, value] of Object.entries(sent)) {
    if (field === "id" || field === "recordedAt" || value === undefined) continue;
    const [a, b] = [show(existing[field]), show(value)];
    if (a !== b) out.push({ field, existing: a, received: b });
  }
  return out;
}

/**
 * Writes `values` once per natural key: the same values again → `duplicate`, the same key with
 * other values → `conflict`. The key is looked up before the insert, so a repeat never reaches
 * the table's checks (which would count it twice); a concurrent repeat loses on the unique key.
 */
export async function insertOnce<T extends PgTable>(
  db: Db,
  table: T,
  values: T["$inferInsert"],
  key: SQL,
): Promise<RecordResult<T["$inferSelect"]>> {
  // Generic over the table: tsc needs the widening to PgTable.
  const anyTable = table as PgTable;
  const find = async () =>
    (await db.select().from(anyTable).where(key).limit(1))[0] as T["$inferSelect"] | undefined;
  const judge = (row: T["$inferSelect"]): RecordResult<T["$inferSelect"]> => {
    const conflicts = differences(row, values);
    return conflicts.length === 0
      ? { status: "duplicate", row }
      : { status: "conflict", row, conflicts };
  };
  const before = await find();
  if (before !== undefined) return judge(before);
  const [created] = (await db
    .insert(table)
    .values(values)
    .onConflictDoNothing()
    .returning()) as T["$inferSelect"][];
  if (created !== undefined) return { status: "created", row: created };
  const after = await find();
  if (after === undefined)
    throw new Error("insert skipped on a conflict, but no row has the natural key");
  return judge(after);
}
