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
  type TeamsMessageObject,
  type TeamsReadParams,
  type TeamsReadRequest,
} from "./port.js";

export const TEAMS_POST_MESSAGE_PAYLOAD_SCHEMA = "levyrail.teams_post_message.v1";

/** Closed list (docs/connectors/teams-post-message.md §1). The API answers each with `422 invalid_payload`. */
export const TEAMS_POST_MESSAGE_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_team",
  "invalid_channel",
  "invalid_body_type",
  "invalid_text_hash",
  "invalid_sender",
  "invalid_summary",
  "invalid_account",
] as const;
export type TeamsPostMessageErrorCode = (typeof TEAMS_POST_MESSAGE_ERROR_CODES)[number];

const fail = (code: TeamsPostMessageErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

/** A team or an Entra object id: a GUID. Graph returns it lower-case; the payload is lower-cased. */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A channel id as Graph names it: `19:` and an opaque token, ending `@thread.tacv2` (or `.skype`). */
const CHANNEL = /^19:[A-Za-z0-9_-]{1,100}@thread\.(?:tacv2|skype)$/;
const HASH = /^[0-9a-f]{64}$/;
/** SHA-256 of the empty text: a message with no text cannot be planned (spec §1). */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * `teams.post_message` (docs/connectors/teams-post-message.md, ADR-030): the agent posts with its
 * own credential; Levyrail reads that one message back with its verifier app (read-only, one team,
 * resource-specific consent) and compares the SHA-256 of `body.content`. As for Slack and Discord,
 * the text is never in the payload, the plan, the port's answer or the evidence.
 */
export const teamsPostMessageAdapter: Adapter = {
  types: ["teams.post_message"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    onlyKeys(
      payload,
      ["team_id", "channel_id", "body_type", "text_sha256", "sender_id", "summary", "account"],
      "$",
    );
    for (const k of ["team_id", "channel_id", "body_type", "text_sha256", "sender_id", "summary"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const team = payload.team_id;
    if (typeof team !== "string" || !GUID.test(team)) fail("invalid_team", "$.team_id");
    const channel = payload.channel_id;
    if (typeof channel !== "string" || !CHANNEL.test(channel))
      fail("invalid_channel", "$.channel_id");
    const bodyType = payload.body_type;
    if (bodyType !== "text" && bodyType !== "html") fail("invalid_body_type", "$.body_type");
    const hash = payload.text_sha256;
    if (typeof hash !== "string" || !HASH.test(hash) || hash === EMPTY_SHA256)
      fail("invalid_text_hash", "$.text_sha256");
    const sender = payload.sender_id;
    if (typeof sender !== "string" || !GUID.test(sender)) fail("invalid_sender", "$.sender_id");
    const summary = payload.summary;
    if (
      typeof summary !== "string" ||
      summary.trim() === "" ||
      length(summary) > 200 ||
      CONTROL.test(summary)
    )
      fail("invalid_summary", "$.summary");
    const teamId = (team as string).toLowerCase();
    const out: Record<string, Json> = {
      team_id: teamId,
      channel_id: channel as string,
      body_type: bodyType as string,
      text_sha256: hash as string,
      sender_id: (sender as string).toLowerCase(),
      summary: summary as string,
    };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: TEAMS_POST_MESSAGE_PAYLOAD_SCHEMA,
      payload: out,
      target: {
        host: "graph.microsoft.com",
        url: `https://graph.microsoft.com/v1.0/teams/${teamId}/channels/${channel as string}/messages`,
      },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== TEAMS_POST_MESSAGE_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    if (
      typeof p.team_id !== "string" ||
      typeof p.channel_id !== "string" ||
      (p.body_type !== "text" && p.body_type !== "html") ||
      typeof p.text_sha256 !== "string" ||
      typeof p.sender_id !== "string"
    )
      return [];
    const params: TeamsReadParams = {
      provider: "teams",
      team_id: p.team_id,
      channel_id: p.channel_id,
      body_type: p.body_type,
      text_sha256: p.text_sha256,
      sender_id: p.sender_id,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier; see `slackPostMessageAdapter`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = teamsPostMessageAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as TeamsReadParams;
    const read = await (
      port as (req: TeamsReadRequest) => Promise<ConnectorRead<TeamsMessageObject>>
    )({ provider: "teams", operation: "channel_message", params, action_id: ctx.action_id });
    const judged = judgeTeamsMessage(params, read);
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
  o: TeamsMessageObject | null,
  extra: { failed?: string; error?: string; matched_by?: "reported" } = {},
) => ({
  provider: "teams",
  verdict,
  object_id: o === null ? null : `${o.channel_id}/${o.id}`,
  // Only a time is stored as one (#1053): Graph's `createdDateTime`, else null.
  posted_at: o !== null && Number.isFinite(parseTime(o.created_at)) ? o.created_at : null,
  failed: extra.failed ?? null,
  matched_by: extra.matched_by ?? null,
  error: extra.error ?? null,
});

const validPlan = (p: Partial<TeamsReadParams> | null): p is TeamsReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "teams" &&
  typeof p.team_id === "string" &&
  typeof p.channel_id === "string" &&
  (p.body_type === "text" || p.body_type === "html") &&
  typeof p.text_sha256 === "string" &&
  typeof p.sender_id === "string";

/**
 * What the read of the one message the agent reported proves about THIS action (docs/connectors/
 * teams-post-message.md §4, hard rule 6), in the order of the spec's table; the first failing check
 * decides. That the team is on the account's list is checked by the worker before any call (check 1).
 * The time is Graph's `createdDateTime`, compared by the second with the token: the token's own
 * second is `unknown`. An answer that cannot be read is `unknown`, never a fail. Which message
 * verifies at most one action per org is enforced where the evidence is stored (`object_id`).
 */
export function judgeTeamsMessage(
  params: unknown,
  read: ConnectorRead<TeamsMessageObject>,
): ConnectorCheckRead {
  const p = params as Partial<TeamsReadParams> | null;
  const unknown = (error: string, o: TeamsMessageObject | null = null): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, { error, ...(o === null ? {} : { matched_by: "reported" }) }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("list_truncated");
  const issuedMs = parseTime(read.context.token_issued_at);
  // An unreadable token time proves nothing about when a message was posted (hard rule 6).
  if (!Number.isFinite(issuedMs)) return unknown("invalid_plan");

  // 2. found (a 404 after a successful post is never a fail)
  const reported = read.context.reported_object_id;
  if (reported === null) return unknown("reported_missing");
  const o = read.objects.find((x) => x.id === reported);
  if (o === undefined) return unknown("item_not_found");

  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed, matched_by: "reported" }),
  });
  // 3. a post in this channel, not an event or a reply
  if (o.team_id.toLowerCase() !== p.team_id || o.channel_id !== p.channel_id)
    return mismatch("wrong_parent");
  if (o.message_type !== "message") return unknown("invalid_plan", o);
  if (o.reply_to_id !== null) return mismatch("wrong_parent");
  // 4. made after the token
  const madeMs = parseTime(o.created_at);
  if (!Number.isFinite(madeMs)) return unknown("malformed", o);
  if (madeMs < issuedMs) {
    if (Math.floor(madeMs / 1000) < Math.floor(issuedMs / 1000))
      return mismatch("object_older_than_token");
    return unknown("same_second_as_token", o);
  }
  // 5. sent by the approved party
  if (o.from_id === null) return unknown("malformed", o);
  if (o.from_id.toLowerCase() !== p.sender_id) return mismatch("author");
  // 6. not deleted
  if (o.deleted_at !== null) return mismatch("text");
  // 7. what was approved: an empty content proves nothing about the text
  if (o.content_sha256 === EMPTY_SHA256) return unknown("malformed", o);
  if (o.body_type !== p.body_type || o.content_sha256 !== p.text_sha256) return mismatch("text");
  // 8. not edited since
  if (o.last_edited_at !== null) return mismatch("text");
  return { result: "pass", evidence: evidence("pass", o, { matched_by: "reported" }) };
}
