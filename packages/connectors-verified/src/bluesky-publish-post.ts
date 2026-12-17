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
  type BlueskyPostObject,
  type BlueskyReadParams,
  type BlueskyReadRequest,
  type ConnectorCheckRead,
  type ConnectorRead,
} from "./port.js";

export const BLUESKY_PUBLISH_POST_PAYLOAD_SCHEMA = "levyrail.bluesky_publish_post.v1";

/** Closed list (docs/connectors/bluesky.md §1). The API answers each with `422 invalid_payload`. */
export const BLUESKY_PUBLISH_POST_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_did",
  "invalid_text_hash",
  "invalid_summary",
  "invalid_account",
] as const;
export type BlueskyPublishPostErrorCode = (typeof BLUESKY_PUBLISH_POST_ERROR_CODES)[number];

const fail = (code: BlueskyPublishPostErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

/**
 * A DID the atproto accepts for an account (docs, `atproto.com/specs/did`): `did:plc` with its 24
 * base32 characters, or a hostname-level `did:web` (no path, so no second colon).
 */
const DID =
  /^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z][a-z0-9-]{0,61}[a-z0-9])$/;
/** A DNS name is at most 253 characters; the host of a `did:web` is read from the DID. */
const DID_MAX = "did:web:".length + 253;
const HASH = /^[0-9a-f]{64}$/;
/** SHA-256 of the empty text: a post with no text cannot be planned (spec §1). */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const POST_URI = /^at:\/\/(did:[^/]+)\/app\.bsky\.feed\.post\/([A-Za-z0-9._:~-]{1,512})$/;

/**
 * `bluesky.publish_post` (docs/connectors/bluesky.md): the agent posts with its own credential;
 * Levyrail holds none. It reads the record from the author's PDS and the AppView's view of it, both
 * public `GET`s, and compares the SHA-256 of the text. As for Slack and Discord, the text is never
 * in the payload, the plan, the port's answer or the evidence.
 */
export const blueskyPublishPostAdapter: Adapter = {
  types: ["bluesky.publish_post"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    onlyKeys(payload, ["did", "text_sha256", "summary", "account"], "$");
    for (const k of ["did", "text_sha256", "summary"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const did = payload.did;
    if (typeof did !== "string" || did.length > DID_MAX || !DID.test(did))
      fail("invalid_did", "$.did");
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
      did: did as string,
      text_sha256: hash as string,
      summary: summary as string,
    };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: BLUESKY_PUBLISH_POST_PAYLOAD_SCHEMA,
      payload: out,
      // The author's PDS is chosen by the account holder and is not known until the DID document is
      // read (spec §3), so the target names the public profile, never a host Levyrail writes to.
      target: { host: "bsky.app", url: `https://bsky.app/profile/${did as string}` },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== BLUESKY_PUBLISH_POST_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    if (typeof p.did !== "string" || typeof p.text_sha256 !== "string") return [];
    const params: BlueskyReadParams = {
      provider: "bluesky",
      did: p.did,
      text_sha256: p.text_sha256,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier; see `slackPostMessageAdapter`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = blueskyPublishPostAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as BlueskyReadParams;
    const read = await (
      port as (req: BlueskyReadRequest) => Promise<ConnectorRead<BlueskyPostObject>>
    )({ provider: "bluesky", operation: "post", params, action_id: ctx.action_id });
    const judged = judgeBlueskyPost(params, read);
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
  o: BlueskyPostObject | null,
  extra: { failed?: string; error?: string; matched_by?: "reported" } = {},
) => ({
  provider: "bluesky",
  verdict,
  object_id: o === null ? null : o.uri,
  // Only a time is stored as one (#1053): the AppView's `indexedAt`, else null. `record.createdAt` is
  // set by the client and is never used.
  posted_at:
    o?.indexed_at != null && Number.isFinite(parseTime(o.indexed_at)) ? o.indexed_at : null,
  failed: extra.failed ?? null,
  matched_by: extra.matched_by ?? null,
  error: extra.error ?? null,
});

const validPlan = (p: Partial<BlueskyReadParams> | null): p is BlueskyReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "bluesky" &&
  typeof p.did === "string" &&
  typeof p.text_sha256 === "string";

/**
 * What the two reads of the one post the agent reported prove about THIS action (docs/connectors/
 * bluesky.md §4, hard rule 6), in the order of the spec; the first failing check decides. The time is
 * the AppView's `indexedAt`, compared by the second with the token: a post indexed earlier than the
 * token's own millisecond, in that second, is `unknown`. An answer that cannot be read is `unknown`, never a fail. Which post verifies at most
 * one action per org is enforced where the evidence is stored (`object_id` is its key).
 */
export function judgeBlueskyPost(
  params: unknown,
  read: ConnectorRead<BlueskyPostObject>,
): ConnectorCheckRead {
  const p = params as Partial<BlueskyReadParams> | null;
  const unknown = (error: string, o: BlueskyPostObject | null = null): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, { error, ...(o === null ? {} : { matched_by: "reported" }) }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("list_truncated");
  const issuedMs = parseTime(read.context.token_issued_at);
  // An unreadable token time proves nothing about when a post was made (hard rule 6).
  if (!Number.isFinite(issuedMs)) return unknown("invalid_plan");

  const reported = read.context.reported_object_id;
  if (reported === null) return unknown("reported_missing");
  // 2 (first, so nothing of another account is read as a verdict): the URI is a post of THIS DID
  const m = POST_URI.exec(reported);
  if (m === null) return unknown("invalid_plan");
  // The record key `.` and `..` are not keys (atproto.com/specs/record-key); the port builds a request from it.
  if (m[2] === "." || m[2] === "..") return unknown("invalid_plan");
  if (m[1] !== p.did) return unknown("account_mismatch");
  // 1. found, on both sources, with the same cid
  const o = read.objects.find((x) => x.uri === reported);
  if (o === undefined || o.appview_cid === null || o.indexed_at === null)
    return unknown("item_not_found");
  if (o.appview_cid !== o.pds_cid) return unknown("ambiguous", o);

  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed, matched_by: "reported" }),
  });
  // 3. made after the token: the time Bluesky first indexed the post
  const madeMs = parseTime(o.indexed_at);
  if (!Number.isFinite(madeMs)) return unknown("malformed", o);
  if (madeMs < issuedMs) {
    if (Math.floor(madeMs / 1000) < Math.floor(issuedMs / 1000))
      return mismatch("object_older_than_token");
    return unknown("same_second_as_token", o);
  }
  // 4. what was approved
  if (o.text_sha256 !== p.text_sha256) return mismatch("text");
  return { result: "pass", evidence: evidence("pass", o, { matched_by: "reported" }) };
}
