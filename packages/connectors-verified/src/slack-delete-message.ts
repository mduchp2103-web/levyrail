import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, type Obj, zeroCostEstimate } from "./common.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type SlackMessageStateObject,
  type SlackMessageStateReadParams,
  type SlackMessageStateReadRequest,
} from "./port.js";

export const SLACK_DELETE_MESSAGE_PAYLOAD_SCHEMA = "levyrail.slack_delete_message.v1";

/**
 * Closed list. The API answers each with `422 invalid_payload`. `invalid_channel` is the code
 * `slack.post_message` uses for the same field, so one Slack channel has one code.
 */
export const SLACK_DELETE_MESSAGE_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_channel",
  "invalid_ts",
  "invalid_account",
] as const;
export type SlackDeleteMessageErrorCode = (typeof SLACK_DELETE_MESSAGE_ERROR_CODES)[number];

const fail = (code: SlackDeleteMessageErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

/** A conversation id, as `slack.post_message` takes it. */
const CHANNEL = /^[CGD][A-Z0-9]{8,20}$/;
/**
 * Slack's `ts`: ten digits of seconds (no leading zero), a dot, six digits. One fixed width, so two
 * of them compare as strings in the order of time.
 */
export const SLACK_TS = /^[1-9][0-9]{9}\.[0-9]{6}$/;

/**
 * `slack.delete_message` (ADR-020 §3.2): the reverse of `slack.post_message`, proposed only as an
 * undo (§3.1). The agent deletes the message it posted with its own Slack token (delegated, as the
 * original); Levyrail reads the channel at exactly that `ts` with the customer's read-only token and
 * stores the evidence. Nothing is spent: the estimate is a declared `0`.
 *
 * Known limits (ADR-020 §3.2 (c), (d)): one read proves absence, so a message that Slack's retention
 * policy removed, or that a person deleted before the undo's token, passes too. An absence has no
 * time, so the evidence states only that the message was not there when it was read, never who
 * removed it.
 *
 * It is not registered with `POST /v1/actions`: a reverse type is accepted only through the undo
 * route (ADR-020 §3.5), which fills `channel` and `ts` from the original's evidence.
 */
export const slackDeleteMessageAdapter: Adapter = {
  types: ["slack.delete_message"],
  modes: ["delegated"],
  // A reverse type (ADR-020 §3.1, A1): only the undo path builds its payload, from the original's
  // evidence. `POST /v1/actions` refuses it through `registry.undoOnly`, before `resolve`.
  undo_only: true,
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    onlyKeys(payload, ["channel", "ts", "account"], "$");
    for (const k of ["channel", "ts"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const channel = payload.channel;
    if (typeof channel !== "string" || !CHANNEL.test(channel)) fail("invalid_channel", "$.channel");
    const ts = payload.ts;
    if (typeof ts !== "string" || !SLACK_TS.test(ts)) fail("invalid_ts", "$.ts");
    const out: Record<string, Json> = { channel: channel as string, ts: ts as string };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: SLACK_DELETE_MESSAGE_PAYLOAD_SCHEMA,
      payload: out,
      target: { host: "slack.com", url: "https://slack.com/api/chat.delete" },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== SLACK_DELETE_MESSAGE_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    if (typeof p.channel !== "string" || !CHANNEL.test(p.channel)) return [];
    if (typeof p.ts !== "string" || !SLACK_TS.test(p.ts)) return [];
    const params: SlackMessageStateReadParams = { provider: "slack", channel: p.channel, ts: p.ts };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier, as `notion.archive_page`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = slackDeleteMessageAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as SlackMessageStateReadParams;
    const read = await (
      port as (req: SlackMessageStateReadRequest) => Promise<ConnectorRead<SlackMessageStateObject>>
    )({ provider: "slack", operation: "message_at", params, action_id: ctx.action_id });
    const judged = judgeSlackDeletedMessage(params, read);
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

/** What the read showed at that `ts`: nothing, a tombstone, or the message itself. */
type State = "absent" | "tombstone" | "present";

const evidence = (
  verdict: "pass" | "mismatch" | "unknown",
  p: SlackMessageStateReadParams | null,
  state: State | null,
  extra: { failed?: string; error?: string } = {},
) => ({
  provider: "slack",
  verdict,
  // The message the undo deletes, as the original's evidence names it (`<channel>:<ts>`). The
  // database keys an undo's evidence as `<object_id>#undo` (ADR-020 §3.2, migration 0149
  // `undo_evidence_key`), so it never takes its original's key.
  object_id: p === null || state === null ? null : `${p.channel}:${p.ts}`,
  object_status: state,
  // An absence has no time (ADR-020 §3.2 (d)): no time of the message is claimed.
  posted_at: null,
  failed: extra.failed ?? null,
  error: extra.error ?? null,
});

const validPlan = (
  p: Partial<SlackMessageStateReadParams> | null,
): p is SlackMessageStateReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "slack" &&
  typeof p.channel === "string" &&
  CHANNEL.test(p.channel) &&
  typeof p.ts === "string" &&
  SLACK_TS.test(p.ts);

/** The shape the port promises; anything else is a broken answer (spec §4.1). */
const wellFormed = (o: SlackMessageStateObject | null | undefined): o is SlackMessageStateObject =>
  o != null &&
  typeof o === "object" &&
  typeof o.channel === "string" &&
  CHANNEL.test(o.channel) &&
  typeof o.ts === "string" &&
  SLACK_TS.test(o.ts) &&
  o.id === `${o.channel}:${o.ts}` &&
  typeof o.tombstone === "boolean";

/**
 * What one read of the channel at the undo's `ts` proves (ADR-020 §3.2, hard rule 6). The read is
 * `conversations.history` with `latest=ts`, `inclusive`, `limit=1`, so Slack answers the newest
 * message at or before that `ts`, or none:
 * - none, or an older message: the message is no longer there, a pass (`absent`);
 * - the message itself as a `tombstone` (deleted, but it had replies): a pass (`tombstone`);
 * - the message itself, not a tombstone: a mismatch (`failed` `status`), it is still there.
 * A read error is `unknown`, never an absence. An answer from another channel, a message newer than
 * the `ts` asked for, more than one message, or a malformed one is `unknown` / `malformed`: the port
 * did not make the read the plan names.
 */
export function judgeSlackDeletedMessage(
  params: unknown,
  read: ConnectorRead<SlackMessageStateObject>,
): ConnectorCheckRead {
  const p = params as Partial<SlackMessageStateReadParams> | null;
  const unknown = (error: string): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", null, null, { error }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("list_truncated");
  const pass = (state: State): ConnectorCheckRead => ({
    result: "pass",
    evidence: evidence("pass", p, state),
  });
  if (read.objects.length === 0) return pass("absent");
  if (read.objects.length > 1) return unknown("malformed");
  const o = read.objects[0];
  if (!wellFormed(o) || o.channel !== p.channel || o.ts > p.ts) return unknown("malformed");
  if (o.ts < p.ts) return pass("absent");
  if (o.tombstone) return pass("tombstone");
  return {
    result: "fail",
    evidence: evidence("mismatch", p, "present", { failed: "status" }),
  };
}
