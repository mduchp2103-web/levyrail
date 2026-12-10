import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/**
 * The queue of prompt edits (f2 spec §4, migration 0103). When an action is no longer pending,
 * every approval prompt that was sent for it is edited once: the message then states the
 * action's status and carries no buttons. Rows are written by the database in the transaction
 * that ends the wait; the worker claims, edits, and writes what happened.
 */
const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

export interface ClaimedChatPromptEdit {
  readonly editId: string;
  readonly orgId: string;
  readonly channel: "telegram" | "slack";
  /** The chat the prompt was sent to. */
  readonly destination: string;
  /** The provider's id of the message to edit. */
  readonly providerMessageId: string;
  /** Read its status inside `withOrg(orgId)` to word the edit. */
  readonly actionId: string;
  /** 1 to 5: hand it back to `finishChatPromptEdit`. */
  readonly attempt: number;
}

/**
 * Takes up to `limit` (1 to 100) due edits, across orgs: NO org context, call it on the tenant
 * pool itself. Each returned edit was checked again (org not locked, chat on, the chat still
 * the linked one) and is leased for two minutes; unfinished, it comes back after that. An edit
 * must therefore be safe to repeat: write the action's status as it is, without buttons.
 */
export async function claimChatPromptEdits(
  db: Db,
  limit: number,
): Promise<ClaimedChatPromptEdit[]> {
  const rows = await rowsOf<{
    edit_id: string;
    org_id: string;
    channel: "telegram" | "slack";
    destination: string;
    provider_message_id: string;
    action_id: string;
    attempt: number | string;
  }>(
    db,
    sql`select edit_id, org_id, channel, destination, provider_message_id, action_id, attempt
          from claim_chat_prompt_edits(${limit}::integer)`,
  );
  return rows.map((r) => ({
    editId: r.edit_id,
    orgId: r.org_id,
    channel: r.channel,
    destination: r.destination,
    providerMessageId: r.provider_message_id,
    actionId: r.action_id,
    attempt: Number(r.attempt),
  }));
}

/** What an attempt to edit concluded. */
export type ChatPromptEditVerdict =
  | { readonly result: "done" | "failed"; readonly reason: string }
  | { readonly result: "retry"; readonly reason: string; readonly retryAfterSeconds?: number };

/**
 * Writes the verdict on the pending edit of exactly this attempt. `stale`: the row is finished
 * or was claimed again since (a later attempt owns it); nothing changed.
 */
export async function finishChatPromptEdit(
  db: Db,
  f: { readonly editId: string; readonly attempt: number; readonly verdict: ChatPromptEditVerdict },
): Promise<"recorded" | "stale"> {
  const v = f.verdict;
  const after = v.result === "retry" ? (v.retryAfterSeconds ?? null) : null;
  const [row] = await rowsOf<{ r: "recorded" | "stale" }>(
    db,
    sql`select finish_chat_prompt_edit(${f.editId}::uuid, ${f.attempt}::integer, ${v.result},
                                       ${v.reason}, ${after}::integer) as r`,
  );
  if (row === undefined) throw new Error("finish_chat_prompt_edit returned no row");
  return row.r;
}
