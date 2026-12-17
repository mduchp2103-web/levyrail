// The Discord read of the `connector_read` port (ADR-029 §2.1, §2.2; docs/connectors/discord.md
// §4–§5). One shared verifier bot for all guilds: its token and user id are environment variables
// of the worker, never a row. At most three `GET`s on `discord.com/api/v10`, in this order, each
// stopping the read at the first that does not pass:
//   1. `/channels/{channel}`: the channel is a text channel of the account's guild;
//   2. `/channels/{channel}/permissions/member/{bot}`: the guard, the bot can write nothing there;
//   3. `/channels/{channel}/messages/{id}`: the message.
// No redirect, no paging link, no configurable base URL, no method but `GET`. Every stop is an
// `unavailable` code, never a pass or a fail. Nothing of the answer is kept but ids, a type, an
// edit flag and the SHA-256 of the content: the text never leaves this file.
import { createHash } from "node:crypto";
import type {
  ConnectorRead,
  ConnectorReadError,
  DiscordMessageObject,
  DiscordReadRequest,
} from "@levyrail/connectors-verified";
import { type BoundedGetOptions, type BoundedRead, boundedGet } from "@levyrail/bounded-http";

export const DISCORD_HOST = "discord.com";
export const DISCORD_READ_MAX_BYTES = 1024 * 1024;
const SNOWFLAKE = /^[0-9]{1,20}$/;
/** SHA-256 of the empty string: what the judge reads as "the bot may not see the content". */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/**
 * The closed write list of ADR-029 §2.2 (docs `topics/permissions`): the bits that let a bot post,
 * re-permission or moderate. Adding one is an amendment of the ADR; each has a test.
 */
export const DISCORD_WRITE_BITS: readonly bigint[] = [
  3n, // Administrator
  4n, // Manage Channels
  11n, // Send Messages
  13n, // Manage Messages
  28n, // Manage Roles (edits the overwrite the guard depends on)
  29n, // Manage Webhooks
  34n, // Manage Threads
  35n, // Create Public Threads
  36n, // Create Private Threads
  38n, // Send Messages in Threads
  51n, // Pin Messages
  1n, // Kick Members
  2n, // Ban Members
  5n, // Manage Guild
  27n, // Manage Nicknames
  30n, // Manage Guild Expressions
  33n, // Manage Events
  40n, // Moderate Members
].map((b) => 1n << b);

/** What the connect step stored for one account: its guild, the account's `host` (ADR-029 §2.4). */
export interface DiscordAccount {
  readonly guildId: string;
}

export interface DiscordReadContext {
  readonly orgId: string;
  readonly account: DiscordAccount | null;
  readonly tokenIssuedAt: string;
  readonly reported: string | null;
}

export interface DiscordReadDeps {
  /** Either null: no verifier bot is configured, so every read ends `no_credential`. */
  readonly botToken: string | null;
  readonly botUserId: string | null;
  readonly read: Omit<BoundedGetOptions, "allowedHosts" | "maxRedirects" | "maxBytes" | "headers">;
  /** Development and tests only: the TCP port of a local fake. */
  readonly devPort?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Reads one org may make per minute: one org must not use the bot's rate limits for all. */
  readonly perOrgPerMinute?: number;
  /** After this many `401`/`403` in a row for one guild, it is not read for `coolOffMs`. */
  readonly refusalsBeforeStop?: number;
  readonly coolOffMs?: number;
  readonly get?: typeof boundedGet;
}

class Stop extends Error {
  constructor(readonly code: ConnectorReadError) {
    super(code);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** True when the bitfield holds any bit of the closed write list. */
export const canWrite = (permissions: bigint): boolean =>
  DISCORD_WRITE_BITS.some((bit) => (permissions & bit) !== 0n);

/**
 * The reader of one worker process. The budget and the refusal counts are in memory only; a
 * restart forgets them.
 */
export function discordReader(deps: DiscordReadDeps) {
  const get = deps.get ?? boundedGet;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const perMinute = deps.perOrgPerMinute ?? 60;
  const refusalsBeforeStop = deps.refusalsBeforeStop ?? 3;
  const coolOffMs = deps.coolOffMs ?? 5 * 60_000;
  const port = deps.devPort === undefined ? "" : `:${String(deps.devPort)}`;
  const reads = new Map<string, number[]>();
  const refused = new Map<string, { count: number; until: number }>();

  const noteRefusal = (guild: string, refusedNow: boolean): void => {
    if (!refusedNow) {
      refused.delete(guild);
      return;
    }
    const count = (refused.get(guild)?.count ?? 0) + 1;
    refused.set(guild, {
      count,
      until: count >= refusalsBeforeStop ? now() + coolOffMs : (refused.get(guild)?.until ?? 0),
    });
  };

  const spend = (orgId: string): void => {
    const t = now();
    const recent = (reads.get(orgId) ?? []).filter((x) => x > t - 60_000);
    if (recent.length >= perMinute) throw new Stop("provider_unavailable");
    recent.push(t);
    reads.set(orgId, recent);
  };

  /** One `GET`; a `429` is retried read-only and bounded. The final status, and the body on 200. */
  async function call(
    path: string,
    token: string,
    guild: string,
  ): Promise<{ status: number; body: Buffer | null }> {
    for (let attempt = 0; ; attempt++) {
      const r: BoundedRead = await get(
        `https://${DISCORD_HOST}${port}/api/v10${path}`,
        {
          ...deps.read,
          allowedHosts: new Set([DISCORD_HOST]),
          maxRedirects: 0,
          maxBytes: DISCORD_READ_MAX_BYTES,
          headers: { authorization: `Bot ${token}` },
        },
        "application/json",
      );
      let status: number;
      let body: Buffer | null = null;
      if (r.kind === "response") {
        status = r.status;
        body = r.body;
      } else if (r.error === "http_error") status = r.status;
      else
        throw new Stop(
          r.error === "timeout" || r.error === "transport" ? "provider_unavailable" : "read_failed",
        );
      // `Retry-After` is not exposed by the bounded client: bounded exponential backoff instead.
      if (status === 429 && attempt < 2) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (status === 429 || status >= 500) throw new Stop("provider_unavailable");
      if (status === 401) {
        noteRefusal(guild, true);
        throw new Stop("no_credential");
      }
      return { status, body };
    }
  }

  const json = (body: Buffer | null): Record<string, unknown> => {
    try {
      const v: unknown = body === null ? null : JSON.parse(body.toString("utf8"));
      if (isObj(v)) return v;
    } catch {
      // falls through
    }
    throw new Stop("read_failed");
  };

  async function read(
    req: DiscordReadRequest,
    ctx: DiscordReadContext,
  ): Promise<ConnectorRead<DiscordMessageObject>> {
    const { guild_id: guild, channel_id: channel } = req.params;
    if (!SNOWFLAKE.test(guild) || !SNOWFLAKE.test(channel)) throw new Stop("read_failed");
    if (ctx.account === null) throw new Stop("no_credential");
    if (deps.botToken === null || deps.botUserId === null || !SNOWFLAKE.test(deps.botUserId))
      throw new Stop("no_credential");
    // The payload's guild is the account's, before any request (hard rule 2).
    if (ctx.account.guildId !== guild) throw new Stop("account_mismatch");
    const context = { token_issued_at: ctx.tokenIssuedAt, reported_object_id: ctx.reported };
    const none = { result: "ok", context, objects: [], truncated: false } as const;
    if (ctx.reported === null || !SNOWFLAKE.test(ctx.reported)) return none;
    const stopped = refused.get(guild);
    if (stopped !== undefined && stopped.until > now()) throw new Stop("scope_missing");
    spend(ctx.orgId);
    const token = deps.botToken;

    // 1. the channel: a text channel of this guild, or one answer for every other case
    const channelRead = await call(`/channels/${channel}`, token, guild);
    if (channelRead.status === 403 || channelRead.status === 404) {
      if (channelRead.status === 403) noteRefusal(guild, true);
      throw new Stop("account_mismatch");
    }
    if (channelRead.status !== 200) throw new Stop("read_failed");
    const ch = json(channelRead.body);
    const type = ch.type;
    if (typeof ch.guild_id !== "string" || typeof type !== "number") throw new Stop("read_failed");
    if (ch.guild_id !== guild) throw new Stop("account_mismatch");
    if (type !== 0 && type !== 5) {
      // A thread or a voice channel is not read (the judge ends `invalid_plan` on the type, before
      // it looks at anything else of this placeholder, which holds nothing of Discord's).
      return {
        result: "ok",
        context,
        objects: [
          {
            id: ctx.reported,
            channel_id: channel,
            guild_id: guild,
            channel_type: type,
            content_sha256: EMPTY_SHA256,
            edited: false,
          },
        ],
        truncated: false,
      };
    }

    // 2. the guard: the bot must not be able to write in this channel
    const guard = await call(
      `/channels/${channel}/permissions/member/${deps.botUserId}`,
      token,
      guild,
    );
    if (guard.status === 403 || guard.status === 404) {
      if (guard.status === 403) noteRefusal(guild, true);
      throw new Stop("scope_missing");
    }
    if (guard.status !== 200) throw new Stop("read_failed");
    const bits = json(guard.body).permissions;
    if (typeof bits !== "string" || !/^[0-9]{1,20}$/.test(bits)) throw new Stop("read_failed");
    const value = BigInt(bits);
    if (value >= 1n << 64n) throw new Stop("read_failed");
    if (canWrite(value)) throw new Stop("credential_can_write");

    // 3. the message
    const m = await call(`/channels/${channel}/messages/${ctx.reported}`, token, guild);
    if (m.status === 404) return none;
    if (m.status === 403) {
      noteRefusal(guild, true);
      throw new Stop("scope_missing");
    }
    if (m.status !== 200) throw new Stop("read_failed");
    noteRefusal(guild, false);
    const msg = json(m.body);
    if (
      typeof msg.id !== "string" ||
      !SNOWFLAKE.test(msg.id) ||
      typeof msg.channel_id !== "string" ||
      typeof msg.content !== "string"
    )
      throw new Stop("read_failed");
    return {
      result: "ok",
      context,
      objects: [
        {
          id: msg.id,
          channel_id: msg.channel_id,
          guild_id: ch.guild_id,
          channel_type: type,
          content_sha256: createHash("sha256").update(msg.content, "utf8").digest("hex"),
          edited: msg.edited_timestamp !== null && msg.edited_timestamp !== undefined,
        },
      ],
      truncated: false,
    };
  }

  return {
    async read(
      req: DiscordReadRequest,
      ctx: DiscordReadContext,
    ): Promise<ConnectorRead<DiscordMessageObject>> {
      try {
        return await read(req, ctx);
      } catch (e) {
        // Never the cause: an error text could hold a header or the token.
        return { result: "unavailable", code: e instanceof Stop ? e.code : "read_failed" };
      }
    },
  };
}

/** A start-up refusal. Its messages name the variable and the rule, never a value. */
export class DiscordReadConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscordReadConfigError";
  }
}

const TOKEN_VAR = "LEVYRAIL_DISCORD_BOT_TOKEN";
const BOT_ID_VAR = "LEVYRAIL_DISCORD_BOT_USER_ID";

/**
 * The worker's Discord reader from its environment (ADR-029 §2.1): neither variable set (absent
 * or blank) is off, `null`, and every Discord read ends `no_credential`; one without the other, a
 * token that is not a header-safe token (printable, no space, 20 to 200 characters) or a bot user
 * id that is not a snowflake stops the start-up. One reader per process, so its budget is the
 * process's.
 */
export function discordReaderFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  read: DiscordReadDeps["read"],
  extra: Pick<DiscordReadDeps, "devPort"> = {},
): ReturnType<typeof discordReader> | null {
  const token = env[TOKEN_VAR];
  const botId = env[BOT_ID_VAR];
  if ((token ?? "").trim() === "" && (botId ?? "").trim() === "") return null;
  for (const [name, value, other] of [
    [TOKEN_VAR, token, BOT_ID_VAR],
    [BOT_ID_VAR, botId, TOKEN_VAR],
  ] as const) {
    if ((value ?? "").trim() === "")
      throw new DiscordReadConfigError(`${name} is required with ${other}`);
  }
  if (!/^[!-~]{20,200}$/.test(token as string))
    throw new DiscordReadConfigError(
      `${TOKEN_VAR} must be 20 to 200 printable characters, no spaces`,
    );
  if (!SNOWFLAKE.test(botId as string))
    throw new DiscordReadConfigError(`${BOT_ID_VAR} must be a Discord id (digits only)`);
  return discordReader({
    botToken: token as string,
    botUserId: botId as string,
    read,
    ...extra,
  });
}
