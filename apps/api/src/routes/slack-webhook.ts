// The Slack webhook: linking and button presses (docs/debut/f2-chat-approval-spec.md §2, §4, §6).
// `POST /internal/chat/slack` is Slack's Events API and interactivity URL, called by Slack, not by
// a customer: it is not in the public OpenAPI document or the SDKs and carries no credential. What
// it trusts, in order:
//
// 1. `X-Slack-Signature`: `v0=` + HMAC-SHA256 under the signing secret of
//    `v0:<X-Slack-Request-Timestamp>:<raw body>`, compared in constant time, the timestamp within
//    5 minutes either side, computed over the body as received (strict UTF-8, a BOM kept, so the
//    text is those bytes exactly), before anything parses it. Bad, missing, not UTF-8 or over the
//    size bound: 401, nothing read, written or logged. Slack's
//    `url_verification` challenge is answered only after this.
// 2. Slack's own signed fields: the workspace (`team_id`, `team.id`) and the person (`user`); the
//    tenant comes from the database functions, never from the body (hard rule 2).
//
// Linking: the person sends the code from the dashboard in the Levyrail app's direct message.
// The event's `channel` is that direct message (`D…`, `channel_type: "im"`, the only private
// Slack chat), so it is the destination; `redeem_chat_link_code` links `<team>:<user>` only when
// the code's org has a live installation of that workspace. No bot token is needed and no reply
// is sent (the person confirms the pending identity in the dashboard anyway, §2 step 4): the
// installation's token is reachable only inside its org, which only the code names.
//
// A press (`block_actions`) is decided by the path every provider shares (./chat-press.ts). Its
// answer is an ephemeral message posted once to Slack's `response_url` (hooks.slack.com only, no
// redirect, bounded, never retried: rule 5). It starts once the decision has committed and is not
// awaited: the 200 goes out right after, so Slack has its answer within 3 s.
// A request Slack retries (`X-Slack-Retry-Num`: it had no answer in 3 s) is acknowledged and not
// read: the first one is done or under way, and everything it can carry is idempotent by state.
import { redeemChatLinkCode } from "@levyrail/db";
import {
  SLACK_WINDOW_SECONDS,
  parseSlackInteraction,
  slackPayloadOf,
  slackPressReply,
  verifySlackSignature,
} from "@levyrail/notify";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import { AuthConfigError } from "../auth/config.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import type { ChatRouteDeps } from "./chat.js";
import { CHAT_CODE_ALPHABET, CHAT_CODE_LENGTH, chatCodeHmac, normalizeChatLinkCode } from "./chat-code.js"; // prettier-ignore
import { decideChatPress } from "./chat-press.js";

export const SLACK_WEBHOOK_PATH = "/internal/chat/slack";
/** An event or a press of our message is a few KiB; anything larger is not one this route reads. */
const MAX_BODY = 64 * 1024;
const RESPOND_TIMEOUT_MS = 2_500;
const BODY_DEADLINE_MS = 3_000;
const TEAM_ID = /^T[A-Z0-9]{2,20}$/;
const USER_ID = /^[UW][A-Z0-9]{2,20}$/;
const DM_ID = /^D[A-Z0-9]{8,20}$/;
const CODE = new RegExp(`^[${CHAT_CODE_ALPHABET}]{${String(CHAT_CODE_LENGTH)}}$`);

export interface SlackWebhookDeps {
  /** `LEVYRAIL_SLACK_SIGNING_SECRET`: the app's signing secret. */
  readonly signingSecret: string;
  /** Posts the answer of a press to its `response_url`. Default: one bounded `fetch`. */
  readonly respond?: (url: string, body: unknown) => Promise<void>;
  /** The whole body must arrive within this many ms (default 3 000: Slack itself waits 3 s). */
  readonly bodyDeadlineMs?: number;
}

/**
 * `LEVYRAIL_SLACK_SIGNING_SECRET` (spec §6): absent → the route is not registered. Slack's value is
 * 32 hex characters; 32 to 256 letters and digits are accepted. Never the value of another secret,
 * and it needs `LEVYRAIL_CHAT_CODE_KEY`, as Telegram's. The message names the variable only.
 */
export function slackSigningSecretOf(
  env: Readonly<Record<string, string | undefined>>,
  others: readonly string[],
): string | null {
  const raw = env.LEVYRAIL_SLACK_SIGNING_SECRET;
  if (raw === undefined) return null;
  if (!/^[A-Za-z0-9]{32,256}$/.test(raw))
    throw new AuthConfigError("LEVYRAIL_SLACK_SIGNING_SECRET must be 32 to 256 letters and digits");
  if (others.includes(raw))
    throw new AuthConfigError("LEVYRAIL_SLACK_SIGNING_SECRET must differ from the other keys");
  if (env.LEVYRAIL_CHAT_CODE_KEY === undefined)
    throw new AuthConfigError("LEVYRAIL_SLACK_SIGNING_SECRET needs LEVYRAIL_CHAT_CODE_KEY");
  return raw;
}

/**
 * The values `LEVYRAIL_SLACK_SIGNING_SECRET` must differ from: the server's secrets known at this
 * time (the API's own keys, Telegram's secrets, the connector key, the Turnstile, end-to-end and
 * Resend secrets, the execution-token keys and the two database role passwords) and every OAuth
 * client secret (`LEVYRAIL_…_CLIENT_SECRET`). A secret added later belongs here too.
 */
export function slackOtherSecretsOf(env: Readonly<Record<string, string | undefined>>): string[] {
  const named = [
    "LEVYRAIL_SESSION_SECRET",
    "LEVYRAIL_IP_HASH_KEY",
    "LEVYRAIL_API_KEY_PEPPER",
    "LEVYRAIL_CHAT_CODE_KEY",
    "LEVYRAIL_TELEGRAM_WEBHOOK_SECRET",
    "LEVYRAIL_TELEGRAM_BOT_TOKEN",
    "LEVYRAIL_CONNECTOR_SECRET_KEY",
    "LEVYRAIL_TURNSTILE_SECRET",
    "LEVYRAIL_E2E_SECRET",
    "LEVYRAIL_WEB_FORWARD_SECRET",
    "LEVYRAIL_MCP_FORWARD_SECRET",
    "LEVYRAIL_RESEND_API_KEY",
    "LEVYRAIL_TOKEN_KEYS",
    "LEVYRAIL_RUNTIME_ROLE_PASSWORD",
    "LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD",
  ];
  const clientSecrets = Object.keys(env).filter((k) => /^LEVYRAIL_\w+_CLIENT_SECRET$/.test(k));
  return [...named, ...clientSecrets]
    .map((k) => env[k])
    .filter((v): v is string => v !== undefined && v !== "");
}

/**
 * The body under `limit` bytes as exactly the text Slack signed: strict UTF-8 with a leading BOM
 * kept, so the HMAC of the text is the HMAC of the bytes received. Over the bound or not UTF-8:
 * null.
 */
async function readSignedBody(
  req: Request,
  limit: number,
  deadlineMs: number,
): Promise<string | null> {
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // A body that does not come in time is as good as unsigned: never wait for it (W2-3).
  const late = new Promise<"late">((resolve) => {
    setTimeout(() => {
      resolve("late");
    }, deadlineMs).unref();
  });
  for (;;) {
    const next = await Promise.race([reader.read(), late]);
    if (next === "late") {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    const { done, value } = next;
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

/** The shape `verifySlackSignature` demands of the two headers, checked before the body is read. */
function signatureHeadersLookRight(
  timestamp: string | undefined,
  signature: string | undefined,
  nowSeconds: number,
): boolean {
  return (
    timestamp !== undefined &&
    signature !== undefined &&
    /^[0-9]{1,12}$/.test(timestamp) &&
    Math.abs(nowSeconds - Number(timestamp)) <= SLACK_WINDOW_SECONDS &&
    /^v0=[0-9a-f]{64}$/.test(signature)
  );
}

const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/**
 * A code a person sent in the app's direct message: the workspace, the person, the conversation
 * and the code as spelled. `null`: not that (a channel, a group, a bot, an edit, a person homed in
 * another workspace, a text that is not a code), and the route writes nothing.
 */
export function parseSlackLinkMessage(
  body: unknown,
): { teamId: string; userId: string; channel: string; code: string } | null {
  const b = obj(body);
  const e = obj(b?.["event"]);
  if (b?.["type"] !== "event_callback" || e === undefined) return null;
  const teamId = b["team_id"];
  const { user: userId, channel, text } = e;
  if (typeof teamId !== "string" || !TEAM_ID.test(teamId)) return null;
  if (e["type"] !== "message" || e["channel_type"] !== "im") return null;
  if (e["subtype"] !== undefined || e["bot_id"] !== undefined) return null;
  if (typeof userId !== "string" || !USER_ID.test(userId)) return null;
  if (typeof channel !== "string" || !DM_ID.test(channel)) return null;
  // The person's home workspace, when Slack sends it, is this one (as `slackWhoOf` for a press).
  for (const home of [e["team"], e["user_team"]])
    if (home !== undefined && home !== teamId) return null;
  if (typeof text !== "string" || text.length > 64) return null;
  const code = normalizeChatLinkCode(text.trim());
  return CODE.test(code) ? { teamId, userId, channel, code } : null;
}

const respondOnce = async (url: string, body: unknown): Promise<void> => {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(RESPOND_TIMEOUT_MS),
  });
  await r.body?.cancel();
  if (!r.ok) throw new Error(`response_url answered ${String(r.status)}`);
};

export function registerSlackWebhook(
  app: Hono<Env>,
  deps: ApiDeps,
  chat: ChatRouteDeps,
  slack: SlackWebhookDeps,
): void {
  const nothing = (c: Context<Env>) => c.body(null, 200);
  const respond = slack.respond ?? respondOnce;

  app.post(SLACK_WEBHOOK_PATH, async (c) => {
    const now = (deps.now ?? (() => new Date()))();
    // W2-3: a request without well-formed signature headers cannot be verified whatever its body
    // says: answer at once and do not read it (what the Telegram route and `/v1/actions` do).
    if (
      !signatureHeadersLookRight(
        c.req.header("X-Slack-Request-Timestamp"),
        c.req.header("X-Slack-Signature"),
        Math.floor(now.getTime() / 1000),
      )
    )
      return problemResponse(c, "unauthorized");
    const raw = await readSignedBody(c.req.raw, MAX_BODY, slack.bodyDeadlineMs ?? BODY_DEADLINE_MS);
    if (
      raw === null ||
      !verifySlackSignature({
        signingSecret: slack.signingSecret,
        timestamp: c.req.header("X-Slack-Request-Timestamp"),
        signature: c.req.header("X-Slack-Signature"),
        rawBody: raw,
        nowSeconds: Math.floor(now.getTime() / 1000),
      })
    )
      return problemResponse(c, "unauthorized");
    if (c.req.header("X-Slack-Retry-Num") !== undefined) return nothing(c);
    try {
      return await handle(c, raw);
    } catch (cause) {
      // Only the database's error code: its message may quote a value of the request.
      const code = (cause as { code?: unknown } | null)?.code;
      deps.logger?.error("slack webhook: database error", typeof code === "string" ? code : undefined); // prettier-ignore
      return nothing(c);
    }
  });

  const handle = async (c: Context<Env>, raw: string): Promise<Response> => {
    if (slackPayloadOf(raw) !== undefined) {
      const press = parseSlackInteraction(raw);
      if (press === null) return nothing(c);
      const result = await decideChatPress(deps, {
        provider: "slack",
        externalId: `${press.teamId}:${press.userId}`,
        promptId: press.promptId,
        decision: press.decision,
      });
      if (press.responseUrl !== null)
        void respond(press.responseUrl, slackPressReply(result)).catch(() => {
          deps.logger?.error("slack webhook: the answer to a press was not posted");
        });
      return nothing(c);
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return nothing(c);
    }
    const b = obj(body);
    if (b?.["type"] === "url_verification") {
      const challenge = b["challenge"];
      return typeof challenge === "string" && challenge.length <= 200
        ? c.json({ challenge })
        : nothing(c);
    }
    const link = parseSlackLinkMessage(body);
    if (link === null) return nothing(c);
    // The outcome is not sent back (no token, see above); past the guessing limits nothing is
    // counted either (§2 step 3).
    await redeemChatLinkCode(deps.db, {
      provider: "slack",
      externalId: `${link.teamId}:${link.userId}`,
      destination: link.channel,
      destinationLabel: `Slack ${link.userId}`,
      codeHmac: chatCodeHmac(chat.codeKey, link.code),
    });
    return nothing(c);
  };
}
