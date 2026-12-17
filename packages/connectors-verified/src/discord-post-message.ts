import { createHash } from "node:crypto";
import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, length, type Obj, parseTime, zeroCostEstimate } from "./common.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type DiscordMessageObject,
  type DiscordReadParams,
  type DiscordReadRequest,
} from "./port.js";

export const DISCORD_POST_MESSAGE_PAYLOAD_SCHEMA = "levyrail.discord_post_message.v1";

/** Closed list (docs/connectors/discord.md §1). The API answers each with `422 invalid_payload`. */
export const DISCORD_POST_MESSAGE_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_guild",
  "invalid_channel",
  "invalid_text_hash",
  "invalid_summary",
  "invalid_account",
] as const;
export type DiscordPostMessageErrorCode = (typeof DISCORD_POST_MESSAGE_ERROR_CODES)[number];

const fail = (code: DiscordPostMessageErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

/** A guild or channel id: a snowflake, never a name, a link or a mention. */
const SNOWFLAKE = /^[0-9]{17,20}$/;
const HASH = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** What Discord sends for the content of a message the bot may not read (no Message Content intent). */
const EMPTY_SHA256 = sha256("");

/** Milliseconds since the Unix epoch of a snowflake (`(id >> 22) + 1420070400000`), else `NaN`. */
/** The text types a channel may have: a text channel (0) or an announcement channel (5). */
const TEXT_CHANNEL_TYPES: readonly number[] = [0, 5];

export const snowflakeMs = (id: unknown): number =>
  typeof id === "string" && SNOWFLAKE.test(id)
    ? Number((BigInt(id) >> 22n) + 1420070400000n)
    : Number.NaN;

/**
 * `discord.post_message` (docs/connectors/discord.md, ADR-029): the agent posts with its own bot;
 * Levyrail reads that one message back with its verifier bot, behind a permission guard in the port,
 * and compares the SHA-256 of the content. As for Slack, the text is never in the payload, the plan,
 * the port's answer or the evidence: only its hash, which the port computes and discards the text.
 */
export const discordPostMessageAdapter: Adapter = {
  types: ["discord.post_message"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    onlyKeys(payload, ["guild_id", "channel_id", "text_sha256", "summary", "account"], "$");
    for (const k of ["guild_id", "channel_id", "text_sha256", "summary"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const guild = payload.guild_id;
    if (typeof guild !== "string" || !SNOWFLAKE.test(guild)) fail("invalid_guild", "$.guild_id");
    const channel = payload.channel_id;
    if (typeof channel !== "string" || !SNOWFLAKE.test(channel))
      fail("invalid_channel", "$.channel_id");
    // The hash of the empty text is refused: an empty content is what a bot without the Message
    // Content intent receives, and must never match a plan (spec §1).
    const hash = payload.text_sha256;
    if (typeof hash !== "string" || !HASH.test(hash) || hash === EMPTY_SHA256)
      fail("invalid_text_hash", "$.text_sha256");
    const summary = payload.summary;
    if (
      typeof summary !== "string" ||
      summary.trim() === "" ||
      length(summary) > 200 ||
      CONTROL.test(summary)
    )
      fail("invalid_summary", "$.summary");
    const out: Record<string, Json> = {
      guild_id: guild as string,
      channel_id: channel as string,
      text_sha256: hash as string,
      summary: summary as string,
    };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: DISCORD_POST_MESSAGE_PAYLOAD_SCHEMA,
      payload: out,
      target: {
        host: "discord.com",
        url: `https://discord.com/api/v10/channels/${channel as string}/messages`,
      },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== DISCORD_POST_MESSAGE_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    if (
      typeof p.guild_id !== "string" ||
      typeof p.channel_id !== "string" ||
      typeof p.text_sha256 !== "string"
    )
      return [];
    const params: DiscordReadParams = {
      provider: "discord",
      guild_id: p.guild_id,
      channel_id: p.channel_id,
      text_sha256: p.text_sha256,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier; see `slackPostMessageAdapter`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = discordPostMessageAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as DiscordReadParams;
    const read = await (
      port as (req: DiscordReadRequest) => Promise<ConnectorRead<DiscordMessageObject>>
    )({ provider: "discord", operation: "channel_message", params, action_id: ctx.action_id });
    const judged = judgeDiscordMessage(params, read);
    if (judged.result === "pass")
      return {
        kind: "present",
        evidence: judged.evidence,
        ...(judged.evidence.object_id === null
          ? {}
          : { external_action_id: judged.evidence.object_id }),
      };
    const error = judged.evidence.error;
    if (judged.result === "unknown" && error !== null)
      return { kind: "inconclusive", code: error as string };
    return { kind: "not_seen", evidence: judged.evidence };
  },
};

const evidence = (
  verdict: "pass" | "mismatch" | "unknown",
  o: DiscordMessageObject | null,
  extra: { failed?: string; error?: string; matched_by?: "reported" } = {},
) => {
  const at = snowflakeMs(o?.id);
  return {
    provider: "discord",
    verdict,
    object_id: o === null ? null : `${o.channel_id}/${o.id}`,
    // Only a time is stored as one (#1053): the time Discord made the id, else null.
    posted_at: Number.isFinite(at) ? new Date(at).toISOString() : null,
    failed: extra.failed ?? null,
    matched_by: extra.matched_by ?? null,
    error: extra.error ?? null,
  };
};

const validPlan = (p: Partial<DiscordReadParams> | null): p is DiscordReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "discord" &&
  typeof p.guild_id === "string" &&
  typeof p.channel_id === "string" &&
  typeof p.text_sha256 === "string";

/**
 * What a read of the one message the agent reported proves about THIS action (docs/connectors/
 * discord.md §4, hard rule 6), in the order of the spec's table; the first failing check decides.
 * The time is the snowflake's, compared by the second with the token: the message's own second is
 * `unknown`, never a pass or a fail. An answer that cannot be read is `unknown`, never a fail.
 * Which message verifies at most one action per org is enforced where the evidence is stored
 * (`object_id` is its key), not here.
 */
export function judgeDiscordMessage(
  params: unknown,
  read: ConnectorRead<DiscordMessageObject>,
): ConnectorCheckRead {
  const p = params as Partial<DiscordReadParams> | null;
  const unknown = (error: string, o: DiscordMessageObject | null = null): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, { error, ...(o === null ? {} : { matched_by: "reported" }) }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("list_truncated");
  const issuedMs = parseTime(read.context.token_issued_at);
  // An unreadable token time proves nothing about when a message was posted (hard rule 6).
  if (!Number.isFinite(issuedMs)) return unknown("invalid_plan");

  const reported = read.context.reported_object_id;
  if (reported === null) return unknown("reported_missing");
  const o = read.objects.find((x) => x.id === reported);
  if (o === undefined) return unknown("item_not_found");

  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed, matched_by: "reported" }),
  });
  // 2. belongs to the account
  if (o.channel_id !== p.channel_id) return mismatch("wrong_parent");
  if (o.guild_id !== p.guild_id) return unknown("account_mismatch", o);
  if (!TEXT_CHANNEL_TYPES.includes(o.channel_type)) return unknown("invalid_plan", o);
  // 3. made after the token: the time Discord put in the id
  const madeMs = snowflakeMs(o.id);
  if (!Number.isFinite(madeMs)) return unknown("malformed", o);
  if (madeMs < issuedMs) {
    if (Math.floor(madeMs / 1000) < Math.floor(issuedMs / 1000))
      return mismatch("object_older_than_token");
    return unknown("same_second_as_token", o);
  }
  // 4. what was approved: an empty content is a bot that may not read it, not a different text
  if (o.content_sha256 === EMPTY_SHA256) return unknown("scope_missing", o);
  if (o.content_sha256 !== p.text_sha256) return mismatch("text");
  // 5. not edited since
  if (o.edited) return mismatch("text");
  return { result: "pass", evidence: evidence("pass", o, { matched_by: "reported" }) };
}
