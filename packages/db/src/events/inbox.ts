import { and, eq, ne, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { type INBOX_RESULTS, inboxEvents, inboxProcessing } from "../schema.js";

export type InboxResult = (typeof INBOX_RESULTS)[number];

export interface InboxEventInput {
  readonly source: string;
  /** The sender's id (CloudEvent id). */
  readonly eventId: string;
  readonly type: string;
  readonly payloadHash: string;
  readonly payloadPiiId?: string | null;
  /** Stores the raw payload in the vault; called only for an event not seen before. */
  readonly storePayload?: () => Promise<string>;
  readonly receivedAt?: Date;
}

/** Stores a received event once. The same (org, source, event id) again is `duplicate`. */
export async function recordInbox(
  db: Db,
  orgId: string,
  e: InboxEventInput,
): Promise<{ status: "new" | "duplicate"; id: string }> {
  const find = () =>
    db
      .select({ id: inboxEvents.id })
      .from(inboxEvents)
      .where(
        and(
          eq(inboxEvents.orgId, orgId),
          eq(inboxEvents.source, e.source),
          eq(inboxEvents.eventId, e.eventId),
        ),
      );
  const [seen] = await find();
  if (seen !== undefined) return { status: "duplicate", id: seen.id };
  const payloadPiiId =
    e.storePayload === undefined ? (e.payloadPiiId ?? null) : await e.storePayload();
  const [row] = await db
    .insert(inboxEvents)
    .values({
      orgId,
      source: e.source,
      eventId: e.eventId,
      type: e.type,
      payloadHash: e.payloadHash,
      payloadPiiId,
      ...(e.receivedAt === undefined ? {} : { receivedAt: e.receivedAt }),
    })
    .onConflictDoNothing()
    .returning({ id: inboxEvents.id });
  if (row !== undefined) return { status: "new", id: row.id };
  const [existing] = await find();
  if (existing === undefined) throw new Error("inbox event vanished after conflict");
  return { status: "duplicate", id: existing.id };
}

/** True once some attempt processed the event to a result other than `invalid`. */
export async function inboxProcessed(
  db: Db,
  orgId: string,
  inboxEventId: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: inboxProcessing.id })
    .from(inboxProcessing)
    .where(
      and(
        eq(inboxProcessing.orgId, orgId),
        eq(inboxProcessing.inboxEventId, inboxEventId),
        ne(inboxProcessing.result, "invalid"),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Appends the outcome of one processing attempt (attempt numbers count up from 1). */
export async function recordInboxProcessing(
  db: Db,
  orgId: string,
  inboxEventId: string,
  result: InboxResult,
  error: string | null = null,
  processedAt: Date = new Date(),
): Promise<number> {
  const rows = await db
    .insert(inboxProcessing)
    .values({
      orgId,
      inboxEventId,
      attempt: sql`(select coalesce(max(attempt), 0) + 1 from inbox_processing where inbox_event_id = ${inboxEventId})`,
      result,
      error,
      processedAt,
    })
    .returning({ attempt: inboxProcessing.attempt });
  const attempt = rows[0]?.attempt;
  if (attempt === undefined) throw new Error("inbox processing insert returned no row");
  return attempt;
}
