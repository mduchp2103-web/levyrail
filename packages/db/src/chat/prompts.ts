import { sql } from "drizzle-orm";
import { decideApprovalOutcome } from "../actions/api.js";
import type { Db } from "../db.js";
import type { ChatProvider } from "./link.js";

/**
 * Approval prompts in chat and the press of their buttons (f2 spec §3 and §4, ADR-013,
 * migration 0077). The tenant of a press comes from `resolveChatPress`, never from the webhook's
 * body (hard rule 2); the decision is the dashboard's own function with the hash stored when
 * the prompt was made (hard rule 4).
 */
const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

/**
 * Called by the proposal, in its transaction, when the action is left `PENDING`: one prompt and
 * one pending delivery per live identity of the org with a private chat, when chat delivery is
 * on and the estimate is within the ceiling. Returns how many prompts were made.
 */
export async function offerChatApproval(
  tx: Db,
  o: { readonly actionId: string; readonly withButtons: boolean },
): Promise<number> {
  const [row] = await rowsOf<{ n: number | string }>(
    tx,
    sql`select offer_chat_approval(${o.actionId}::uuid, ${o.withButtons}) as n`,
  );
  if (row === undefined) throw new Error("offer_chat_approval returned no row");
  return Number(row.n);
}

export interface ChatPress {
  readonly orgId: string;
  readonly userId: string;
  readonly actionId: string;
}

/**
 * Whose prompt a press is for: NO org context and no credential, so call it on the tenant pool
 * itself. `null` says nothing about the prompt: unknown, without buttons, not this account's,
 * an identity that is no longer live, a Slack identity whose workspace is not a live
 * installation of the prompt's org. For Slack, `externalId` is `<team_id>:<user_id>`.
 */
export async function resolveChatPress(
  db: Db,
  p: { readonly promptId: string; readonly provider: ChatProvider; readonly externalId: string },
): Promise<ChatPress | null> {
  const [row] = await rowsOf<{ org_id: string; user_id: string; action_id: string }>(
    db,
    sql`select org_id, user_id, action_id
          from resolve_chat_press(${p.promptId}::uuid, ${p.provider}, ${p.externalId})`,
  );
  return row === undefined
    ? null
    : { orgId: row.org_id, userId: row.user_id, actionId: row.action_id };
}

export type ChatPressOutcomeName =
  | "approved"
  | "rejected"
  | "not_pending"
  | "snapshot_mismatch"
  | "action_expired"
  | "account_locked"
  | "above_ceiling"
  | "chat_off"
  | "identity_not_live";

type Begun = {
  state:
    | "not_found"
    | "used"
    | "open"
    | "identity_not_live"
    | "account_locked"
    | "chat_off"
    | "above_ceiling";
  action_id: string | null;
  snapshot_hash: string | null;
  outcome: ChatPressOutcomeName | null;
};

/**
 * Decides by a button press, as `userId`, inside `withOrg` of the org `resolveChatPress` gave,
 * in ONE transaction: the prompt row is locked first, so two presses give one decision. A later
 * press of either button answers the first outcome with `first: false` and decides nothing.
 * `account_locked`, `above_ceiling`, `chat_off` and `identity_not_live` describe the org now and
 * leave the prompt open; the other outcomes use it up.
 */
export async function decideByChatPress(
  tx: Db,
  p: {
    readonly promptId: string;
    readonly userId: string;
    readonly decision: "approve" | "reject";
    readonly channel: ChatProvider;
    readonly now: Date;
  },
): Promise<{ readonly outcome: ChatPressOutcomeName; readonly first: boolean }> {
  const [b] = await rowsOf<Begun>(
    tx,
    sql`select state, action_id, snapshot_hash, outcome
          from begin_chat_press(${p.promptId}::uuid, ${p.userId}::uuid)`,
  );
  if (b === undefined) throw new Error("begin_chat_press returned no row");
  if (b.state === "not_found") return { outcome: "identity_not_live", first: true };
  if (b.state === "used") {
    if (b.outcome === null) throw new Error("a used prompt without an outcome");
    return { outcome: b.outcome, first: false };
  }
  if (b.state !== "open") return { outcome: b.state, first: true };
  if (b.action_id === null || b.snapshot_hash === null)
    throw new Error("an open prompt without its action");
  const [{ org } = { org: "" }] = await rowsOf<{ org: string }>(
    tx,
    sql`select app_current_org_id()::text as org`,
  );
  const decided = await decideApprovalOutcome(
    tx,
    { orgId: org, userId: p.userId },
    b.action_id,
    { decision: p.decision, snapshotHash: b.snapshot_hash, channel: p.channel },
    p.now,
  );
  // R7-12a: a person below `approver` is refused by the approvals trigger. The chat press has no
  // outcome for it yet, and `not_pending` would say it was decided elsewhere: it fails as before.
  if (decided.outcome === "role_refused")
    throw new Error("chat press: the approver's role may not decide in this org");
  const outcome: ChatPressOutcomeName =
    decided.outcome === "recorded"
      ? p.decision === "approve"
        ? "approved"
        : "rejected"
      : decided.outcome === "mismatch"
        ? "snapshot_mismatch"
        : decided.outcome === "expired"
          ? "action_expired"
          : // Decided, cancelled, invalidated or gone meanwhile (a `replayed` is this user's own
            // earlier decision in the dashboard): nothing was decided here.
            "not_pending";
  await tx.execute(sql`select finish_chat_press(${p.promptId}::uuid, ${outcome})`);
  return { outcome, first: true };
}
