import { type SQL, and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { actions } from "../schema.js";
import type { RoutePrincipal } from "./api.js";

type Action = typeof actions.$inferSelect;

/** The filters of `GET /v1/actions` (api-spec §4.8); every one optional, combined with AND. */
export interface ActionListFilters {
  readonly authorizationStatus?: Action["authorizationStatus"];
  readonly executionStatus?: Action["executionStatus"];
  readonly verificationStatus?: Action["verificationStatus"];
  readonly type?: string;
  readonly executionMode?: Action["executionMode"];
}

export interface ActionListInput {
  readonly filters?: ActionListFilters;
  /** Rows per page, 1 to 100. */
  readonly limit: number;
  /** The `nextCursor` of the previous page. */
  readonly cursor?: string;
}

export interface ActionListPage {
  readonly rows: Action[];
  /** Null on the last page. */
  readonly nextCursor: string | null;
}

/** A cursor that this module did not write. The route answers `400 validation_failed`. */
export class ActionCursorError extends Error {
  constructor() {
    super("the cursor is not one this list wrote");
    this.name = "ActionCursorError";
  }
}

export const ACTION_LIST_MAX = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// `timestamptz::text` under UTC, as the list reads it: microseconds only when not zero.
const STAMP = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?\+00$/;

/**
 * True for a stamp that names a real moment. The shape alone is not enough: Postgres refuses
 * `2026-13-45 99:00:00+00` and the year 0000 when it casts them, which would abort the caller's
 * transaction for a cursor that a client wrote.
 */
function isMoment(stamp: string): boolean {
  const m = STAMP.exec(stamp);
  if (m === null) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (year < 1) return false;
  // Built field by field (years below 100 are not 19xx) and read back: an overflow shows.
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, 0);
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day &&
    d.getUTCHours() === hour &&
    d.getUTCMinutes() === minute &&
    d.getUTCSeconds() === second
  );
}

/** The position after a row: its creation time at full precision, and its id for ties. */
const encodeCursor = (createdAt: string, id: string): string =>
  Buffer.from(JSON.stringify([createdAt, id]), "utf8").toString("base64url");

/**
 * Reads a cursor back. It names a position only, never a tenant, an agent or a kind: the scope
 * of every page comes from the principal again, so a cursor of another caller shows nothing more.
 */
function decodeCursor(cursor: string): { createdAt: string; id: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new ActionCursorError();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw new ActionCursorError();
  const [createdAt, id] = parsed as unknown[];
  if (typeof createdAt !== "string" || typeof id !== "string") throw new ActionCursorError();
  if (!isMoment(createdAt) || !UUID.test(id)) throw new ActionCursorError();
  return { createdAt, id };
}

/**
 * One page of the actions this principal may see (api-spec §4.8), newest first, ties by id.
 * The scope is that of `findOwnedAction`: exact org equality (never only RLS visibility, which
 * shows an agency its client orgs); an agent key sees its own agent's actions of its own kind
 * (ADR-014 §2.3); a person (no `agentId`) sees the org's actions of both kinds.
 * Throws `RangeError` for a limit outside 1 to 100 and {@link ActionCursorError} for a cursor
 * it did not write.
 */
export async function listOwnedActions(
  db: Db,
  principal: RoutePrincipal,
  input: ActionListInput,
): Promise<ActionListPage> {
  const { limit, filters = {} } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > ACTION_LIST_MAX)
    throw new RangeError("limit is an integer from 1 to 100");
  const conditions: SQL[] = [eq(actions.orgId, principal.orgId)];
  if (principal.agentId !== undefined) {
    conditions.push(eq(actions.agentId, principal.agentId));
    conditions.push(eq(actions.sandbox, principal.sandbox === true));
  }
  if (filters.authorizationStatus !== undefined)
    conditions.push(eq(actions.authorizationStatus, filters.authorizationStatus));
  if (filters.executionStatus !== undefined)
    conditions.push(eq(actions.executionStatus, filters.executionStatus));
  if (filters.verificationStatus !== undefined)
    conditions.push(eq(actions.verificationStatus, filters.verificationStatus));
  if (filters.type !== undefined) conditions.push(eq(actions.type, filters.type));
  if (filters.executionMode !== undefined)
    conditions.push(eq(actions.executionMode, filters.executionMode));
  if (input.cursor !== undefined) {
    const after = decodeCursor(input.cursor);
    conditions.push(
      sql`(${actions.createdAt}, ${actions.id}) < (${after.createdAt}::timestamptz, ${after.id}::uuid)`,
    );
  }
  // One row more than the page, to know whether another page exists.
  const found = await db
    .select({
      action: actions,
      stamp: sql<string>`(${actions.createdAt} AT TIME ZONE 'UTC')::text || '+00'`,
    })
    .from(actions)
    .where(and(...conditions))
    .orderBy(desc(actions.createdAt), desc(actions.id))
    .limit(limit + 1);
  const page = found.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: page.map((r) => r.action),
    nextCursor:
      found.length > limit && last !== undefined ? encodeCursor(last.stamp, last.action.id) : null,
  };
}
