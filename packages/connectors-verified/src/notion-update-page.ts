import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import {
  UUID,
  canonicalNotionId,
  isObj,
  isTime,
  length,
  type Obj,
  parseTime,
  zeroCostEstimate,
} from "./common.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type NotionPageObject,
  type NotionPageReadParams,
  type NotionPropertyValue,
  type NotionReadRequest,
} from "./port.js";

export const NOTION_UPDATE_PAGE_PAYLOAD_SCHEMA = "levyrail.notion_update_page.v1";

/** Closed list (spec §2). The API answers each with `422 invalid_payload`. */
export const NOTION_UPDATE_PAGE_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_page",
  "invalid_properties",
  "invalid_account",
] as const;
export type NotionUpdatePageErrorCode = (typeof NOTION_UPDATE_PAGE_ERROR_CODES)[number];

const fail = (code: NotionUpdatePageErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

/** Limits of the payload (spec §2): what Notion itself allows of a name and of one text value. */
const MAX_PROPERTIES = 50;
const MAX_NAME = 100;
const MAX_TEXT = 2000;
// eslint-disable-next-line no-control-regex
const NAME_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// A text value may hold a line break or a tab, nothing else of the control characters.
// eslint-disable-next-line no-control-regex
const TEXT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** A value as the verification compares it: a kind and a string, never a float (spec §4a.4). */
function expected(v: Json | undefined): NotionPropertyValue | null {
  if (typeof v === "string")
    return length(v) <= MAX_TEXT && !TEXT_CONTROL.test(v) ? { kind: "string", value: v } : null;
  if (typeof v === "boolean") return { kind: "boolean", value: v ? "true" : "false" };
  if (typeof v === "number" && Number.isSafeInteger(v)) return { kind: "number", value: String(v) };
  return null;
}

/** The same rule for a Webflow field (F1b §2): both providers compare by one definition. */
export const plainFieldValue = (v: Json | undefined): NotionPropertyValue | null => expected(v);
/**
 * A property or field name: 1 to 100 characters, no control character (spec §4a.4). Not `__proto__`:
 * an assignment to it makes no key, so its value would be missing from the plan (F16-14).
 */
export const validFieldName = (name: string): boolean =>
  name !== "" && name !== "__proto__" && length(name) <= MAX_NAME && !NAME_CONTROL.test(name);

/**
 * `notion.update_page` (spec §2): the agent updates the page with its own Notion token; Levyrail
 * reads the page back with the customer's read-only integration and stores the evidence. Values are
 * strings, safe integers or booleans, so the read-back is an exact comparison (spec §4a.4). The
 * estimate is a declared `0` (spec §2a): nothing is spent.
 */
export const notionUpdatePageAdapter: Adapter = {
  types: ["notion.update_page"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  /** Verify only (ADR-032 §3.2): the page is named by the payload's `page_id`. */
  verify_only: {
    provider: "notion",
    rule: {
      kind: "in_payload",
      objectIdOf: (p) => (typeof p.page_id === "string" ? p.page_id : null),
      canonicalObjectId: canonicalNotionId,
    },
  },
  prepare(payload) {
    onlyKeys(payload, ["page_id", "properties", "account"], "$");
    for (const k of ["page_id", "properties"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const pageId = payload.page_id;
    if (typeof pageId !== "string" || !UUID.test(pageId)) fail("invalid_page", "$.page_id");
    const props = payload.properties;
    if (!isObj(props)) return fail("invalid_properties", "$.properties");
    const names = Object.keys(props);
    if (names.length === 0 || names.length > MAX_PROPERTIES)
      fail("invalid_properties", "$.properties");
    for (const name of names) {
      const path = `$.properties.${name}`;
      if (!validFieldName(name)) fail("invalid_properties", path);
      if (expected(props[name]) === null) fail("invalid_properties", path);
    }
    const out: Record<string, Json> = { page_id: pageId as string, properties: props };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: NOTION_UPDATE_PAGE_PAYLOAD_SCHEMA,
      payload: out,
      target: {
        host: "api.notion.com",
        url: `https://api.notion.com/v1/pages/${pageId as string}`,
      },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== NOTION_UPDATE_PAGE_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    if (typeof p.page_id !== "string" || !isObj(p.properties)) return [];
    const properties: Record<string, NotionPropertyValue> = {};
    for (const [name, v] of Object.entries(p.properties)) {
      const e = expected(v);
      if (e === null || !validFieldName(name)) return [];
      properties[name] = e;
    }
    if (Object.keys(properties).length === 0) return [];
    const params: NotionPageReadParams = {
      provider: "notion",
      page: { id: p.page_id },
      properties,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier; see `stripeRefundAdapter`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = notionUpdatePageAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as NotionPageReadParams;
    const read = await (
      port as (req: NotionReadRequest) => Promise<ConnectorRead<NotionPageObject>>
    )({ provider: "notion", operation: "page", params, action_id: ctx.action_id });
    const judged = judgeNotionPage(params, read);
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
  o: NotionPageObject | null,
  extra: { failed?: string; error?: string; checked?: number } = {},
) => ({
  provider: "notion",
  verdict,
  // One edit of one page verifies one action: the key of the evidence carries the edit time, so
  // a later, honest update of the same page is a new object, never `object_reused` (spec §4a.3).
  object_id: o === null ? null : `${o.id}@${o.last_edited_time}`,
  object_status: o === null ? null : o.archived ? "archived" : "active",
  last_edited_time: isTime(o?.last_edited_time) ? o.last_edited_time : null,
  // A count only: never a property name or value (customer content, spec §4).
  properties_checked: extra.checked === undefined ? null : String(extra.checked),
  failed: extra.failed ?? null,
  error: extra.error ?? null,
});

const minute = (iso: unknown): number => Math.floor(parseTime(iso) / 60_000);

const KINDS = ["string", "number", "boolean"] as const;

const validPlan = (p: Partial<NotionPageReadParams> | null): p is NotionPageReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "notion" &&
  p.page !== undefined &&
  typeof p.page.id === "string" &&
  isObj(p.properties as unknown as Json) &&
  Object.keys(p.properties ?? {}).length > 0 &&
  Object.values(p.properties ?? {}).every(
    (v) =>
      isObj(v as unknown as Json) &&
      (KINDS as readonly string[]).includes(v.kind) &&
      typeof v.value === "string",
  );

/**
 * What a read of the page proves about THIS action (spec §4a, hard rule 6): it is the payload's page,
 * not archived, every named property holds the proposed kind and value, and the page was edited at
 * or after the minute the token was issued (Notion rounds `last_edited_time` to the minute, so the
 * window is one minute, stated). Values that were already equal prove nothing without that last
 * check. Anything else is a mismatch, never a pass; no answer is `unknown`, never a fail.
 */
export function judgeNotionPage(
  params: unknown,
  read: ConnectorRead<NotionPageObject>,
): ConnectorCheckRead {
  const p = params as Partial<NotionPageReadParams> | null;
  const unknown = (error: string, o: NotionPageObject | null = null): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, { error }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("read_truncated");
  if (read.objects.length === 0) return unknown("page_not_found");
  const [o] = read.objects;
  if (o === undefined || read.objects.length > 1) return unknown("ambiguous");
  // Before any verdict (#1053, hard rule 6): a mismatch names its object, whose key carries the
  // edit time, so the stamp must be a time; and an unreadable token time proves nothing.
  const edited = minute(o.last_edited_time);
  if (!Number.isFinite(edited)) return unknown("malformed");
  const issued = minute(read.context.token_issued_at);
  if (!Number.isFinite(issued)) return unknown("invalid_plan");
  const names = Object.entries(p.properties);
  const checked = names.length;
  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed, checked }),
  });
  if (o.id !== p.page.id) return mismatch("wrong_parent");
  if (o.archived) return mismatch("status");
  for (const [name, want] of names) {
    const got = Object.hasOwn(o.properties, name) ? o.properties[name] : undefined;
    if (got === undefined || got.kind !== want.kind || got.value !== want.value)
      return mismatch("properties");
  }
  if (edited < issued) return mismatch("object_older_than_token");
  return { result: "pass", evidence: evidence("pass", o, { checked }) };
}
