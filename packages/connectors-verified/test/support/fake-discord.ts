// A fake Discord for the verification tests (docs/connectors/discord.md §9, ADR-029 §2.2): guilds,
// their channels and types, the bot's permissions, and messages in memory. It records every
// request as the real port would send it, in the order ADR-029 gives: the channel, the guard, the
// message. It answers like the port: a message as ids, the SHA-256 of its content and whether it
// was edited. The text never leaves the port, and no write method exists here.
import { createHash } from "node:crypto";
import type { ConnectorRead, DiscordMessageObject, DiscordReadRequest } from "../../src/index.js";

/** Discord permission bits (docs `topics/permissions`). */
export const ADMINISTRATOR = 1n << 3n;
export const MANAGE_CHANNELS = 1n << 4n;
export const SEND_MESSAGES = 1n << 11n;
export const MANAGE_MESSAGES = 1n << 13n;
export const MANAGE_ROLES = 1n << 28n;
export const MANAGE_WEBHOOKS = 1n << 29n;
export const MANAGE_THREADS = 1n << 34n;
export const CREATE_PUBLIC_THREADS = 1n << 35n;
export const CREATE_PRIVATE_THREADS = 1n << 36n;
export const SEND_MESSAGES_IN_THREADS = 1n << 38n;
export const PIN_MESSAGES = 1n << 51n;
export const WRITE_BITS = [
  ADMINISTRATOR,
  MANAGE_CHANNELS,
  SEND_MESSAGES,
  MANAGE_MESSAGES,
  MANAGE_ROLES,
  MANAGE_WEBHOOKS,
  MANAGE_THREADS,
  CREATE_PUBLIC_THREADS,
  CREATE_PRIVATE_THREADS,
  SEND_MESSAGES_IN_THREADS,
  PIN_MESSAGES,
] as const;
export const VIEW_CHANNEL = 1n << 10n;
export const READ_MESSAGE_HISTORY = 1n << 16n;
/** Add Reactions and Create Invite are normally granted by `@everyone`: not on the write list. */
export const ADD_REACTIONS = 1n << 6n;
export const CREATE_INVITE = 1n << 0n;

export interface FakeDiscordChannel {
  id: string;
  guild_id: string;
  /** 0 text, 5 announcement, 11 public thread, 2 voice. */
  type: number;
}

export interface FakeDiscordMessage {
  /** The snowflake: its time is the time of the message. */
  id: string;
  channel_id: string;
  content: string;
  edited?: boolean;
}

export type FakeDiscordMode = "ok" | "unavailable" | "no_credential" | "forbidden";

/** The snowflake of a moment, as Discord makes it (worker 0, process 0, increment 0). */
export const snowflakeAt = (iso: string): string =>
  ((BigInt(Date.parse(iso)) - 1420070400000n) << 22n).toString();

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export interface FakeDiscordRequest {
  method: string;
  host: string;
  path: string;
}

export function fakeDiscord(
  channels: FakeDiscordChannel[],
  messages: FakeDiscordMessage[] = [],
  botPermissions: bigint = VIEW_CHANNEL | READ_MESSAGE_HISTORY | ADD_REACTIONS | CREATE_INVITE,
) {
  const calls: FakeDiscordRequest[] = [];
  const state = { mode: "ok" as FakeDiscordMode, permissions: botPermissions };
  const record = (path: string) => calls.push({ method: "GET", host: "discord.com", path });
  const port =
    (context: { token_issued_at: string; reported_object_id: string | null }) =>
    (req: DiscordReadRequest): Promise<ConnectorRead<DiscordMessageObject>> => {
      if (state.mode === "no_credential")
        return Promise.resolve({ result: "unavailable", code: "no_credential" });
      if (state.mode === "unavailable")
        return Promise.resolve({ result: "unavailable", code: "provider_unavailable" });
      const { channel_id, guild_id } = req.params;
      // 1. the channel: another guild's, an unknown one and one the bot cannot see are one answer
      record(`/channels/${channel_id}`);
      const channel = channels.find((c) => c.id === channel_id);
      if (channel === undefined || channel.guild_id !== guild_id || state.mode === "forbidden")
        return Promise.resolve({ result: "unavailable", code: "account_mismatch" });
      // 2. the guard
      record(`/channels/${channel_id}/permissions/member/bot`);
      if (WRITE_BITS.some((bit) => (state.permissions & bit) !== 0n))
        return Promise.resolve({ result: "unavailable", code: "credential_can_write" });
      // 3. the message
      if (context.reported_object_id === null)
        return Promise.resolve({ result: "ok", context, objects: [], truncated: false });
      record(`/channels/${channel_id}/messages/${context.reported_object_id}`);
      const objects: DiscordMessageObject[] = messages
        .filter((m) => m.channel_id === channel_id && m.id === context.reported_object_id)
        .map((m) => ({
          id: m.id,
          channel_id: m.channel_id,
          guild_id: channel.guild_id,
          channel_type: channel.type,
          content_sha256: sha256(m.content),
          edited: m.edited === true,
        }));
      return Promise.resolve({ result: "ok", context, objects, truncated: false });
    };
  return { channels, messages, calls, state, port };
}
