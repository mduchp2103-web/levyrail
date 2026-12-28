import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, isTime, length, type Obj, parseTime, zeroCostEstimate } from "./common.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type SlackMessageObject,
  type SlackReadParams,
  type SlackReadRequest,
} from "./port.js";

export const SLACK_POST_MESSAGE_PAYLOAD_SCHEMA = "levyrail.slack_post_message.v1";

/** Closed list (spec §2). The API answers each with `422 invalid_payload`. */
export const SLACK_POST_MESSAGE_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_channel",
  "invalid_text_hash",
  "invalid_summary",
  "invalid_account",
] as const;
export type SlackPostMessageErrorCode = (typeof SLACK_POST_MESSAGE_ERROR_CODES)[number];

const fail = (code: SlackPostMessageErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

/** A conversation id (public channel, private channel or direct message), never a name or a link. */
const CHANNEL = /^[CGD][A-Z0-9]{8,20}$/;
const HASH = /^[0-9a-f]{64}$/;
/** SHA-256 of the empty text: a message of blocks or files only has it, so it says nothing (as for Discord). */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * `slack.post_message` (spec §2, §9 D5): the agent posts with its own Slack token; Levyrail reads the
 * channel history with the customer's read-only token (a mock until a developer account exists) and
 * looks for a message with the hash of the proposed text. The text is never in the payload or the
 * evidence: only its SHA-256, which the port computes and the text is then discarded. Blocks, files
 * and attachments of the message are not compared (a stated limit, spec §4b).
 */
export const slackPostMessageAdapter: Adapter = {
  types: ["slack.post_message"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    onlyKeys(payload, ["channel", "text_sha256", "summary", "account"], "$");
    for (const k of ["channel", "text_sha256", "summary"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const channel = payload.channel;
    if (typeof channel !== "string" || !CHANNEL.test(channel)) fail("invalid_channel", "$.channel");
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
      channel: channel as string,
      text_sha256: hash as string,
      summary: summary as string,
    };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: SLACK_POST_MESSAGE_PAYLOAD_SCHEMA,
      payload: out,
      target: { host: "slack.com", url: "https://slack.com/api/chat.postMessage" },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== SLACK_POST_MESSAGE_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    if (typeof p.channel !== "string" || typeof p.text_sha256 !== "string") return [];
    if (p.text_sha256 === EMPTY_SHA256) return [];
    const params: SlackReadParams = {
      provider: "slack",
      channel: p.channel,
      text_sha256: p.text_sha256,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier; see `stripeRefundAdapter`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = slackPostMessageAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as SlackReadParams;
    const read = await (
      port as (req: SlackReadRequest) => Promise<ConnectorRead<SlackMessageObject>>
    )({ provider: "slack", operation: "channel_history", params, action_id: ctx.action_id });
    const judged = judgeSlackMessage(params, read);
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

type Matched = "reported" | "search";

const evidence = (
  verdict: "pass" | "mismatch" | "unknown",
  o: SlackMessageObject | null,
  extra: { failed?: string; error?: string; matched_by?: Matched } = {},
) => ({
  provider: "slack",
  verdict,
  object_id: o?.id ?? null,
  // Only a time is stored as one (#1053): an unreadable stamp is null, never the raw value.
  posted_at: isTime(o?.posted_at) ? o.posted_at : null,
  failed: extra.failed ?? null,
  matched_by: extra.matched_by ?? null,
  error: extra.error ?? null,
});

const ms = parseTime;
const second = (iso: unknown): number => Math.floor(ms(iso) / 1000);

const validPlan = (p: Partial<SlackReadParams> | null): p is SlackReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "slack" &&
  typeof p.channel === "string" &&
  typeof p.text_sha256 === "string" &&
  p.text_sha256 !== EMPTY_SHA256;

/**
 * What a read of the channel's history proves about THIS action (spec §4a, hard rule 6): the message
 * is in the payload's channel, carries the hash of the proposed text, and was posted at or after the
 * moment the token was issued. Slack's `ts` has microseconds, so the two are compared exactly; the
 * two clocks are not the same one, so a message posted just BEFORE the token within its own second
 * cannot be told from skew: it is `unknown` (`same_second_as_token`), never a pass or a fail.
 * Anything else is a mismatch, never a pass;
 * no answer is `unknown`, never a fail. Which message verifies at most one action per org is
 * enforced where the evidence is stored (`object_id` is its key).
 */
export function judgeSlackMessage(
  params: unknown,
  read: ConnectorRead<SlackMessageObject>,
): ConnectorCheckRead {
  const p = params as Partial<SlackReadParams> | null;
  const unknown = (
    error: string,
    o: SlackMessageObject | null = null,
    matched_by?: Matched,
  ): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, {
      error,
      ...(matched_by === undefined ? {} : { matched_by }),
    }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("list_truncated");
  const issuedMs = ms(read.context.token_issued_at);
  const issued = Math.floor(issuedMs / 1000);
  // An unreadable token time proves nothing about when a message was posted (hard rule 6).
  if (!Number.isFinite(issuedMs)) return unknown("invalid_plan");

  const check = (o: SlackMessageObject, matched_by: Matched): ConnectorCheckRead => {
    const mismatch = (failed: string): ConnectorCheckRead => ({
      result: "fail",
      evidence: evidence("mismatch", o, { failed, matched_by }),
    });
    if (o.channel !== p.channel) return mismatch("wrong_parent");
    if (o.text_sha256 !== p.text_sha256) return mismatch("text");
    if (!Number.isFinite(ms(o.posted_at))) return unknown("malformed", o, matched_by);
    if (ms(o.posted_at) < issuedMs) {
      if (second(o.posted_at) < issued) return mismatch("object_older_than_token");
      return unknown("same_second_as_token", o, matched_by);
    }
    return { result: "pass", evidence: evidence("pass", o, { matched_by }) };
  };

  const reported = read.context.reported_object_id;
  if (reported !== null) {
    const o = read.objects.find((x) => x.id === reported);
    return o === undefined ? unknown("reported_not_in_channel") : check(o, "reported");
  }
  // Nothing was reported: only one message after the token with that text can be this one.
  const passing = read.objects.map((o) => check(o, "search")).filter((r) => r.result === "pass");
  if (passing.length === 1) return passing[0] as ConnectorCheckRead;
  if (passing.length > 1) return unknown("ambiguous");
  const skew = read.objects.some(
    (o) =>
      o.channel === p.channel &&
      o.text_sha256 === p.text_sha256 &&
      ms(o.posted_at) < issuedMs &&
      second(o.posted_at) === issued,
  );
  return unknown(skew ? "same_second_as_token" : "no_match");
}
