import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import type { ChatDeliveryKind, ChatDeliveryStatus } from "../schema.js";

/**
 * The queue of chat deliveries (f2 spec §5, hard rule 5, migration 0078). The worker claims,
 * calls the provider, and writes what `classifyDelivery` of `packages/notify` concluded. A claim
 * IS the record of the attempt: a claimed row reads `unknown` until it is finished, and nothing
 * claims it again, so a send whose fate is not known is never repeated.
 */
const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

export type ChatDeliveryChannel = "telegram" | "slack" | "email";

export interface ClaimedChatDelivery {
  readonly deliveryId: string;
  readonly orgId: string;
  readonly kind: ChatDeliveryKind;
  readonly channel: ChatDeliveryChannel;
  readonly destination: string;
  readonly sourceId: string;
  /** Set for `approval_pending` only, with the action and whether buttons are allowed. */
  readonly promptId: string | null;
  readonly actionId: string | null;
  readonly withButtons: boolean | null;
  /** 1 to 5: hand it back to `finishChatDelivery`. */
  readonly attempt: number;
}

/**
 * Takes up to `limit` (1 to 100) due deliveries, across orgs: NO org context, call it on the
 * tenant pool itself. Each returned row has been checked again (org not locked, chat on, the
 * action still pending, the destination still the org's own) and is already recorded as an
 * attempt. Rows that may no longer be sent are closed `failed` and not returned.
 */
export async function claimChatDeliveries(db: Db, limit: number): Promise<ClaimedChatDelivery[]> {
  const rows = await rowsOf<{
    delivery_id: string;
    org_id: string;
    kind: ChatDeliveryKind;
    channel: ChatDeliveryChannel;
    destination: string;
    source_id: string;
    prompt_id: string | null;
    action_id: string | null;
    with_buttons: boolean | null;
    attempt: number | string;
  }>(
    db,
    sql`select delivery_id, org_id, kind, channel, destination, source_id, prompt_id, action_id,
               with_buttons, attempt
          from claim_chat_deliveries(${limit}::integer)`,
  );
  return rows.map((r) => ({
    deliveryId: r.delivery_id,
    orgId: r.org_id,
    kind: r.kind,
    channel: r.channel,
    destination: r.destination,
    sourceId: r.source_id,
    promptId: r.prompt_id,
    actionId: r.action_id,
    withButtons: r.with_buttons,
    attempt: Number(r.attempt),
  }));
}

/** The verdict of `classifyDelivery`, as the queue stores it. */
export type ChatDeliveryVerdict =
  | { readonly result: "sent"; readonly reason: string; readonly messageRef: string }
  | { readonly result: "unknown" | "failed"; readonly reason: string }
  | { readonly result: "retry"; readonly reason: string; readonly retryAfterSeconds?: number };

/**
 * Writes the verdict on the claimed row of exactly this attempt, once. `stale`: the row is not
 * the claimed row of that attempt (a second finish, a wrong attempt); nothing changed.
 */
export async function finishChatDelivery(
  db: Db,
  f: {
    readonly deliveryId: string;
    readonly attempt: number;
    readonly verdict: ChatDeliveryVerdict;
  },
): Promise<"recorded" | "stale"> {
  const v = f.verdict;
  const ref = v.result === "sent" ? v.messageRef : null;
  const after = v.result === "retry" ? (v.retryAfterSeconds ?? null) : null;
  const [row] = await rowsOf<{ r: "recorded" | "stale" }>(
    db,
    sql`select finish_chat_delivery(${f.deliveryId}::uuid, ${f.attempt}::integer, ${v.result},
                                    ${v.reason}, ${ref}::text, ${after}::integer) as r`,
  );
  if (row === undefined) throw new Error("finish_chat_delivery returned no row");
  return row.r;
}

export interface ChatDeliveryView {
  readonly channel: ChatDeliveryChannel;
  readonly status: ChatDeliveryStatus;
  readonly attempt: number;
  readonly finishedAt: Date | null;
  /** A closed code; `no_answer_recorded` is an attempt whose answer was never written. */
  readonly reason: string | null;
}

/** The deliveries of the prompts of one action of the org of `tx`, without the destination. */
export async function listChatDeliveries(
  tx: Db,
  q: { readonly actionId: string },
): Promise<ChatDeliveryView[]> {
  const rows = await rowsOf<{
    channel: ChatDeliveryChannel;
    status: ChatDeliveryStatus;
    attempt: number | string;
    finished_at: Date | string | null;
    reason: string | null;
  }>(
    tx,
    sql`select channel, status, attempt, finished_at, reason
          from list_chat_deliveries(${q.actionId}::uuid)`,
  );
  return rows.map((r) => ({
    channel: r.channel,
    status: r.status,
    attempt: Number(r.attempt),
    finishedAt: r.finished_at === null ? null : new Date(r.finished_at),
    reason: r.reason,
  }));
}
