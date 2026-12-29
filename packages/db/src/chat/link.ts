import { desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { chatIdentities } from "../schema.js";

/**
 * Linking a chat account to a user (f2 spec §2, migration 0074). A code reaches the database only
 * as a hex HMAC under a server key; the provider's account id and chat id come from the
 * provider's update, never from message text.
 */
export type ChatProvider = "telegram" | "slack";
export type ChatIdentityState = "pending" | "live" | "revoked";

const one = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T | undefined> => {
  const result: unknown = await db.execute(query);
  return (Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows)[0];
};

/**
 * Stores a link code for `userId` (dashboard session, inside `withOrg`). At most three open codes
 * per user: a fourth is `too_many_open`. `ttlSeconds` is 1 to 600.
 */
export async function startChatLink(
  tx: Db,
  link: {
    readonly userId: string;
    readonly provider: ChatProvider;
    /** Hex HMAC-SHA-256 of the code. */
    readonly codeHmac: string;
    readonly ttlSeconds: number;
  },
): Promise<{ expiresAt: Date } | "too_many_open"> {
  const row = await one<{ at: string | Date | null }>(
    tx,
    sql`select start_chat_link(${link.userId}::uuid, ${link.provider}, ${link.codeHmac},
          make_interval(secs => ${link.ttlSeconds})) as at`,
  );
  return row?.at == null ? "too_many_open" : { expiresAt: new Date(row.at) };
}

/**
 * The provider's webhook redeems a code: NO org context and no credential, so call it on the
 * tenant pool itself, as its own statement. `pending`: the code is used up and the account waits
 * for its user's confirmation in the dashboard. `invalid`: unknown, used, expired or another
 * provider's code (counted). `throttled`: 5 wrong codes of this account or 20,000 of the
 * whole provider this hour (0206); nothing was looked up, and the bot answers nothing.
 * Slack (migration 0088): the code's org must have a live installation of the account's
 * workspace; otherwise `invalid`, counted, and the code is not used up. A Slack account or
 * destination of another shape is the caller's bug and throws.
 */
export async function redeemChatLinkCode(
  db: Db,
  redeem: {
    readonly provider: ChatProvider;
    readonly externalId: string;
    /**
     * Where a private message goes (Telegram: the private chat id; Slack: the direct-message
     * conversation `D…`). For Slack `externalId` is `<team_id>:<user_id>` from the signed request.
     */
    readonly destination: string;
    /** The handle the dashboard shows: 1 to 64 characters of plain text. */
    readonly destinationLabel: string;
    readonly codeHmac: string;
  },
): Promise<"pending" | "invalid" | "throttled"> {
  const row = await one<{ outcome: "pending" | "invalid" | "throttled" }>(
    db,
    sql`select redeem_chat_link_code(${redeem.provider}, ${redeem.externalId}, ${redeem.destination},
          ${redeem.destinationLabel}, ${redeem.codeHmac}) as outcome`,
  );
  if (row === undefined) throw new Error("redeem_chat_link_code returned no row");
  return row.outcome;
}

/** The person confirms a pending identity of their own in the dashboard (inside `withOrg`). */
export async function confirmChatIdentity(
  tx: Db,
  o: { readonly userId: string; readonly identityId: string },
): Promise<"live" | "not_found" | "conflict"> {
  const row = await one<{ outcome: "live" | "not_found" | "conflict" }>(
    tx,
    sql`select confirm_chat_identity(${o.userId}::uuid, ${o.identityId}::uuid) as outcome`,
  );
  if (row === undefined) throw new Error("confirm_chat_identity returned no row");
  return row.outcome;
}

/** Revokes an identity of the user for good; a second call answers `revoked` again. */
export async function revokeChatIdentity(
  tx: Db,
  o: { readonly userId: string; readonly identityId: string },
): Promise<"revoked" | "not_found"> {
  const row = await one<{ outcome: "revoked" | "not_found" }>(
    tx,
    sql`select revoke_chat_identity(${o.userId}::uuid, ${o.identityId}::uuid) as outcome`,
  );
  if (row === undefined) throw new Error("revoke_chat_identity returned no row");
  return row.outcome;
}

/**
 * The chat account itself releases its links (migration 0207): every pending or live identity of it,
 * in whatever org, is revoked for good. NO org context, as `redeemChatLinkCode`: `externalId` is the
 * sender the provider names, never message text. Whether there was a link is not told.
 */
export async function releaseChatIdentity(
  db: Db,
  o: { readonly provider: ChatProvider; readonly externalId: string },
): Promise<void> {
  await db.execute(sql`select release_chat_identity(${o.provider}, ${o.externalId})`);
}

export interface ChatIdentity {
  readonly id: string;
  readonly provider: ChatProvider;
  readonly destinationLabel: string;
  /** Where the provider delivers: for Telegram the private chat id. */
  readonly destination: string;
  readonly state: ChatIdentityState;
  readonly linkedAt: Date;
  readonly revokedAt: Date | null;
}

/** The user's own identities, newest first, at most 20 (inside `withOrg`). */
export async function listChatIdentities(
  tx: Db,
  o: { readonly userId: string },
): Promise<ChatIdentity[]> {
  const rows = await tx
    .select({
      id: chatIdentities.id,
      provider: chatIdentities.provider,
      destinationLabel: chatIdentities.destinationLabel,
      destination: chatIdentities.destination,
      state: chatIdentities.state,
      linkedAt: chatIdentities.linkedAt,
      revokedAt: chatIdentities.revokedAt,
    })
    .from(chatIdentities)
    .where(eq(chatIdentities.userId, o.userId))
    .orderBy(desc(chatIdentities.linkedAt), desc(chatIdentities.id))
    .limit(20);
  return rows.map((r) => ({
    ...r,
    provider: r.provider as ChatProvider,
    state: r.state as ChatIdentityState,
  }));
}
