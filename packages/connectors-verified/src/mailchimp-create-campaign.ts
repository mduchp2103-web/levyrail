import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, isObj, length, parseTime, zeroCostEstimate } from "./common.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type MailchimpCampaignObject,
  type MailchimpCampaignReadParams,
  type MailchimpReadRequest,
} from "./port.js";

// `mailchimp.create_campaign` (docs/connectors/mailchimp.md): the agent creates a campaign DRAFT with
// its own Mailchimp key and reports the campaign id; Levyrail reads that one campaign back and checks
// the audience, the subject and that it is still a draft. Nothing is sent or promised about sending.
// The contract names it (`mailchimp` in `CONNECTOR_PROVIDERS`); the registries of the API and the
// worker and the worker's read are separate PRs (C1), so it is not proposable until they land.

export const MAILCHIMP_CREATE_CAMPAIGN_PAYLOAD_SCHEMA = "levyrail.mailchimp_create_campaign.v1";

/**
 * Closed list (spec §1). The API answers each with `422 invalid_payload`. `account_mismatch` (an audience
 * that is not on the account's stored list) is raised by the API, which holds the account row; the
 * adapter sees the payload only, so it is not in this list.
 */
export const MAILCHIMP_CREATE_CAMPAIGN_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_list_id",
  "invalid_subject",
  "invalid_account",
] as const;
export type MailchimpCreateCampaignErrorCode =
  (typeof MAILCHIMP_CREATE_CAMPAIGN_ERROR_CODES)[number];

const fail = (code: MailchimpCreateCampaignErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

/** A campaign id as reported or read back: 1 to 20 letters or digits (spec §1; the real length is to check). */
export const MAILCHIMP_ID = /^[A-Za-z0-9]{1,20}$/;
/**
 * An audience id in the payload: 1 to 20 lower-case letters or digits. It is the form the account row
 * stores (migration 0138), so a payload that names another form is refused here as `invalid_list_id`
 * rather than ending later as `account_mismatch` at the API.
 */
const LIST_ID = /^[0-9a-z]{1,20}$/;
/** The data center of an account row, the part of the host before `.api.mailchimp.com` (spec §5). */
export const DATA_CENTER = /^[a-z]{2,3}[0-9]{1,2}$/;
const MAX_SUBJECT = 150;
// One line: no control character at all, a line break included (spec §1).
// eslint-disable-next-line no-control-regex
const SUBJECT_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const validListId = (v: unknown): v is string => typeof v === "string" && LIST_ID.test(v);
const validSubject = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && length(v) <= MAX_SUBJECT && !SUBJECT_CONTROL.test(v);

export const mailchimpCreateCampaignAdapter: Adapter = {
  types: ["mailchimp.create_campaign"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    for (const k of Object.keys(payload))
      if (!["list_id", "subject_line", "account"].includes(k)) fail("unknown_field", `$.${k}`);
    for (const k of ["list_id", "subject_line"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const { list_id: listId, subject_line: subject } = payload;
    if (!validListId(listId)) return fail("invalid_list_id", "$.list_id");
    if (!validSubject(subject)) return fail("invalid_subject", "$.subject_line");
    const out: Record<string, Json> = { list_id: listId, subject_line: subject };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    // The agent's own data center is its choice; the read goes only to the account row's (spec §1).
    return {
      payload_schema: MAILCHIMP_CREATE_CAMPAIGN_PAYLOAD_SCHEMA,
      payload: out,
      target: { host: "api.mailchimp.com", url: "https://api.mailchimp.com/3.0/campaigns" },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== MAILCHIMP_CREATE_CAMPAIGN_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    if (!validListId(p.list_id) || !validSubject(p.subject_line)) return [];
    const params: MailchimpCampaignReadParams = {
      provider: "mailchimp",
      list_id: p.list_id,
      subject_line: p.subject_line,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = mailchimpCreateCampaignAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as MailchimpCampaignReadParams;
    const read = await (
      port as (req: MailchimpReadRequest) => Promise<ConnectorRead<MailchimpCampaignObject>>
    )({ provider: "mailchimp", operation: "campaign", params, action_id: ctx.action_id });
    const judged = judgeMailchimpCampaign(params, read);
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

/** The receipt's flat shape (spec §6): ids, a status, a time and the verdict; never a subject or an audience. */
const evidence = (
  verdict: "pass" | "mismatch" | "unknown",
  o: MailchimpCampaignObject | null,
  extra: { failed?: string; error?: string } = {},
) => {
  const at = o === null ? Number.NaN : parseTime(o.create_time);
  return {
    provider: "mailchimp",
    verdict,
    // A campaign id never changes, so the key has no time in it (spec §4.5).
    object_id: o === null ? null : `${o.data_center}/campaign/${o.id}`,
    object_status: o === null ? null : o.status,
    created_at: Number.isFinite(at) ? new Date(at).toISOString() : null,
    failed: extra.failed ?? null,
    matched_by: o === null ? null : "reported",
    error: extra.error ?? null,
  };
};

const second = (iso: string): number => Math.floor(parseTime(iso) / 1000);

const validPlan = (
  p: Partial<MailchimpCampaignReadParams> | null,
): p is MailchimpCampaignReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "mailchimp" &&
  validListId(p.list_id) &&
  validSubject(p.subject_line);

/** The shape the port promises; anything else is a broken answer (spec §4.1). */
const wellFormed = (o: MailchimpCampaignObject): boolean =>
  isObj(o as unknown as Json) &&
  validListId(o.id) &&
  typeof o.data_center === "string" &&
  DATA_CENTER.test(o.data_center) &&
  typeof o.status === "string" &&
  /^[a-z0-9_-]{1,32}$/.test(o.status) &&
  Number.isFinite(parseTime(o.create_time)) &&
  (o.subject_line === null || typeof o.subject_line === "string") &&
  (o.list_id === null || validListId(o.list_id));

/**
 * What a read of the reported campaign proves about THIS action (spec §4, hard rule 6): it is the
 * campaign the agent reported, made for the payload's audience, with the approved subject, still a
 * draft, and created at or after the second the token was issued. Anything else is a mismatch,
 * never a pass; no usable answer is `unknown`, never a fail. A definite mismatch of the audience, the
 * subject or the status is named before the time, so a skewed clock never hides it.
 */
export function judgeMailchimpCampaign(
  params: unknown,
  read: ConnectorRead<MailchimpCampaignObject>,
): ConnectorCheckRead {
  const p = params as Partial<MailchimpCampaignReadParams> | null;
  const unknown = (
    error: string,
    o: MailchimpCampaignObject | null = null,
  ): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, { error }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("read_truncated");
  const reported = read.context.reported_object_id;
  if (reported === null || reported === "") return unknown("reported_missing");
  // Before any URL is built: another form is never read (the port enforces it too).
  if (!MAILCHIMP_ID.test(reported)) return unknown("malformed");
  if (read.objects.length === 0) return unknown("item_not_found");
  const [o] = read.objects;
  if (o === undefined || read.objects.length > 1 || !wellFormed(o)) return unknown("malformed");
  if (o.id !== reported) return unknown("malformed");
  // An unreadable token time proves nothing about when the campaign was made (#1053, hard rule 6).
  const issuedMs = parseTime(read.context.token_issued_at);
  if (!Number.isFinite(issuedMs)) return unknown("invalid_plan", o);
  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed }),
  });
  // A campaign with no recipients yet has no list: not the payload's audience (spec §4.2).
  if (o.list_id === null || o.list_id !== p.list_id) return mismatch("wrong_parent");
  if (o.subject_line === null || o.subject_line !== p.subject_line) return mismatch("title");
  if (o.status !== "save") return mismatch("status");
  if (parseTime(o.create_time) < issuedMs) {
    if (second(o.create_time) < Math.floor(issuedMs / 1000))
      return mismatch("object_older_than_token");
    return unknown("same_second_as_token", o);
  }
  return { result: "pass", evidence: evidence("pass", o) };
}
