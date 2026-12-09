import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, isObj, zeroCostEstimate } from "./common.js";
import { plainFieldValue, validFieldName } from "./notion-update-page.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type NotionPropertyValue,
  type WebflowItemObject,
  type WebflowItemReadParams,
  type WebflowReadRequest,
} from "./port.js";

export const WEBFLOW_PUBLISH_ITEM_PAYLOAD_SCHEMA = "levyrail.webflow_publish_item.v1";

/** Closed list (F1b §2). The API answers each with `422 invalid_payload`. */
export const WEBFLOW_PUBLISH_ITEM_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_collection_id",
  "invalid_item_id",
  "invalid_fields",
  "invalid_account",
] as const;
export type WebflowPublishItemErrorCode = (typeof WEBFLOW_PUBLISH_ITEM_ERROR_CODES)[number];

const fail = (code: WebflowPublishItemErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

/** A Webflow object id: 24 lower-case hex characters (F1b §2, to check). Never a path or a URL. */
const WEBFLOW_ID = /^[0-9a-f]{24}$/;
const MAX_FIELDS = 50;

/**
 * `webflow.publish_item` (F1b §2): the agent updates and publishes a CMS item with its own Webflow
 * token; Levyrail reads the **live** item back with the customer's read-only site token and stores
 * the evidence. Field values follow the rules of `notion.update_page` (F1 §4a.4): a string, a safe
 * integer or a boolean, compared exactly. The estimate is a declared `0` (F1 §2a).
 */
export const webflowPublishItemAdapter: Adapter = {
  types: ["webflow.publish_item"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    const allowed = ["collection_id", "item_id", "fields", "account"];
    for (const k of Object.keys(payload)) if (!allowed.includes(k)) fail("unknown_field", `$.${k}`);
    for (const k of ["collection_id", "item_id", "fields"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const collection = payload.collection_id;
    if (typeof collection !== "string" || !WEBFLOW_ID.test(collection))
      fail("invalid_collection_id", "$.collection_id");
    const item = payload.item_id;
    if (typeof item !== "string" || !WEBFLOW_ID.test(item)) fail("invalid_item_id", "$.item_id");
    const fields = payload.fields;
    if (!isObj(fields)) return fail("invalid_fields", "$.fields");
    const names = Object.keys(fields);
    if (names.length === 0 || names.length > MAX_FIELDS) fail("invalid_fields", "$.fields");
    for (const name of names) {
      const path = `$.fields.${name}`;
      if (!validFieldName(name) || plainFieldValue(fields[name]) === null)
        fail("invalid_fields", path);
    }
    const out: Record<string, Json> = {
      collection_id: collection as string,
      item_id: item as string,
      fields,
    };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: WEBFLOW_PUBLISH_ITEM_PAYLOAD_SCHEMA,
      payload: out,
      target: {
        host: "api.webflow.com",
        url: `https://api.webflow.com/v2/collections/${collection as string}/items/${item as string}/live`,
      },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== WEBFLOW_PUBLISH_ITEM_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    if (typeof p.collection_id !== "string" || !WEBFLOW_ID.test(p.collection_id)) return [];
    if (typeof p.item_id !== "string" || !WEBFLOW_ID.test(p.item_id)) return [];
    if (!isObj(p.fields)) return [];
    const fields: Record<string, NotionPropertyValue> = {};
    for (const [name, v] of Object.entries(p.fields)) {
      const e = plainFieldValue(v);
      if (e === null) return [];
      fields[name] = e;
    }
    if (Object.keys(fields).length === 0) return [];
    const params: WebflowItemReadParams = {
      provider: "webflow",
      collection: { id: p.collection_id },
      item: { id: p.item_id },
      fields,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier; see `stripeRefundAdapter`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = webflowPublishItemAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as WebflowItemReadParams;
    const read = await (
      port as (req: WebflowReadRequest) => Promise<ConnectorRead<WebflowItemObject>>
    )({ provider: "webflow", operation: "live_item", params, action_id: ctx.action_id });
    const judged = judgeWebflowItem(params, read);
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

const statusOf = (o: WebflowItemObject): string =>
  o.is_archived ? "archived" : o.is_draft ? "draft" : "live";

const evidence = (
  verdict: "pass" | "mismatch" | "unknown",
  o: WebflowItemObject | null,
  extra: { failed?: string; error?: string; checked?: number } = {},
) => ({
  provider: "webflow",
  verdict,
  // One publish of one item verifies one action (F1b §3.1, as Notion's page edit, F1 §4a.5).
  // The key is built from the parsed time, one canonical spelling, so two spellings of the same
  // publish cannot slip past the used-once key (C4 review of #957).
  object_id:
    o === null || canonical(o.last_published) === null
      ? null
      : `${o.id}@${canonical(o.last_published) ?? ""}`,
  object_status: o === null ? null : statusOf(o),
  // The receipt's one "last changed" time: for Webflow, when the item was last published.
  last_edited_time: o === null ? null : canonical(o.last_published),
  // A count only: never a field name or value (customer content, F1 §4).
  properties_checked: extra.checked === undefined ? null : String(extra.checked),
  failed: extra.failed ?? null,
  error: extra.error ?? null,
});

const ms = (iso: string): number => Date.parse(iso);
/** RFC 3339 in one spelling (`toISOString`), or null when it is not a time. */
const canonical = (iso: string | null): string | null => {
  if (iso === null) return null;
  const t = ms(iso);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const second = (iso: string): number => Math.floor(ms(iso) / 1000);

const KINDS = ["string", "number", "boolean"] as const;

const validPlan = (p: Partial<WebflowItemReadParams> | null): p is WebflowItemReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "webflow" &&
  typeof p.collection?.id === "string" &&
  typeof p.item?.id === "string" &&
  isObj(p.fields as unknown as Json) &&
  Object.keys(p.fields ?? {}).length > 0 &&
  Object.values(p.fields ?? {}).every(
    (v) =>
      isObj(v as unknown as Json) &&
      (KINDS as readonly string[]).includes(v.kind) &&
      typeof v.value === "string",
  );

/**
 * What the live read proves about THIS action (F1b §3.1, hard rule 6): it is the payload's item
 * (the collection rests on the path the port read), it is live (neither a draft nor archived), it
 * was published, every named field holds the proposed kind and value, and it was published at or
 * after the moment the token was issued. Webflow stamps milliseconds (to check), so the times are
 * compared exactly; the two clocks are not one, so a publish just BEFORE the token within its own
 * second is `unknown` (`same_second_as_token`), never a pass or a fail. Fields that already held the
 * values plus a publish after the token verify (stated limit (a) of F1 §4a.5). Anything else is a
 * mismatch, never a pass; no answer is `unknown`, never a fail.
 */
export function judgeWebflowItem(
  params: unknown,
  read: ConnectorRead<WebflowItemObject>,
): ConnectorCheckRead {
  const p = params as Partial<WebflowItemReadParams> | null;
  const unknown = (error: string, o: WebflowItemObject | null = null): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, { error }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("read_truncated");
  // A 404: the item is not live in that collection, which never proves "not written".
  if (read.objects.length === 0) return unknown("item_not_found");
  const [o] = read.objects;
  if (o === undefined || read.objects.length > 1) return unknown("ambiguous");
  const checked = Object.keys(p.fields).length;
  if (o.last_published === null) return unknown("not_published", o);
  // Before any verdict: a mismatch names its object, so the stamp must be a time.
  const publishedMs = ms(o.last_published);
  if (!Number.isFinite(publishedMs)) return unknown("read_failed", o);
  const issuedMs = ms(read.context.token_issued_at);
  if (!Number.isFinite(issuedMs)) return unknown("invalid_plan", o);
  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed, checked }),
  });
  if (o.id !== p.item.id) return mismatch("wrong_parent");
  if (o.is_archived || o.is_draft) return mismatch("status");
  for (const [name, want] of Object.entries(p.fields)) {
    const got = Object.hasOwn(o.fields, name) ? o.fields[name] : undefined;
    if (got === undefined || got.kind !== want.kind || got.value !== want.value)
      return mismatch("properties");
  }
  if (publishedMs < issuedMs) {
    if (second(o.last_published) < Math.floor(issuedMs / 1000))
      return mismatch("object_older_than_token");
    return unknown("same_second_as_token", o);
  }
  return { result: "pass", evidence: evidence("pass", o, { checked }) };
}
