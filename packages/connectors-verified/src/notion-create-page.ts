import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, isObj, isTime, length, type Obj, parseTime, zeroCostEstimate } from "./common.js";
import { plainFieldValue, validFieldName } from "./notion-update-page.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type NotionCreatedPageObject,
  type NotionCreatedPageReadParams,
  type NotionCreatedPageReadRequest,
  type NotionPropertyValue,
} from "./port.js";

// `notion.create_page` (docs/debut/f1c-notion-shopify-content-spec.md, Draft): the agent creates a
// page with its own Notion token and reports its id; Levyrail reads that page back with the
// customer's read-only integration. NOT in any registry until the founder's decisions D-c1 to D-c3
// and C1's port: the type list of the API and the worker does not name it.

export const NOTION_CREATE_PAGE_PAYLOAD_SCHEMA = "levyrail.notion_create_page.v1";

/** Closed list (F1c §1). The API answers each with `422 invalid_payload`. */
export const NOTION_CREATE_PAGE_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_parent",
  "invalid_title",
  "invalid_properties",
  "invalid_account",
] as const;
export type NotionCreatePageErrorCode = (typeof NOTION_CREATE_PAGE_ERROR_CODES)[number];

const fail = (code: NotionCreatePageErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

const MAX_TITLE = 2000;
const MAX_PROPERTIES = 49; // 50 of Notion, less the title
// A title may hold a line break, nothing else of the control characters (F1c §1).
// eslint-disable-next-line no-control-regex
const TITLE_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

const validTitle = (t: Json | undefined): t is string =>
  typeof t === "string" && t !== "" && length(t) <= MAX_TITLE && !TITLE_CONTROL.test(t);

function parentOf(v: Json | undefined): { kind: "page" | "database"; id: string } | null {
  if (!isObj(v)) return null;
  const keys = Object.keys(v);
  if (keys.length !== 1) return null;
  const id = v.page_id ?? v.database_id;
  if (typeof id !== "string" || !UUID.test(id)) return null;
  return { kind: v.page_id !== undefined ? "page" : "database", id };
}

/** A Notion id as one spelling: lower-case, dashed. Undashed ids are Notion's other form. */
function canonicalId(v: string | null): string | null {
  if (v === null) return null;
  const hex = v.toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const notionCreatePageAdapter: Adapter = {
  types: ["notion.create_page"],
  modes: ["delegated"],
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  /** Verify only (ADR-032 §3.2): a new page's id is not in the payload, so the caller gives it. */
  verify_only: { provider: "notion", rule: { kind: "from_caller" } },
  prepare(payload) {
    for (const k of Object.keys(payload))
      if (!["parent", "title", "properties", "account"].includes(k))
        fail("unknown_field", `$.${k}`);
    for (const k of ["parent", "title"])
      if (payload[k] === undefined) fail("missing_field", `$.${k}`);
    const parent = payload.parent;
    const title = payload.title;
    if (parent === undefined || parentOf(parent) === null)
      return fail("invalid_parent", "$.parent");
    if (!validTitle(title)) return fail("invalid_title", "$.title");
    const out: Record<string, Json> = { parent, title };
    if (payload.properties !== undefined) {
      const props = payload.properties;
      if (!isObj(props)) return fail("invalid_properties", "$.properties");
      const names = Object.keys(props);
      if (names.length === 0 || names.length > MAX_PROPERTIES)
        fail("invalid_properties", "$.properties");
      for (const name of names)
        if (!validFieldName(name) || plainFieldValue(props[name]) === null)
          fail("invalid_properties", `$.properties.${name}`);
      out.properties = props;
    }
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: NOTION_CREATE_PAGE_PAYLOAD_SCHEMA,
      payload: out,
      target: { host: "api.notion.com", url: "https://api.notion.com/v1/pages" },
    };
  },
  estimate: (_prepared, declared) => zeroCostEstimate(declared),
  verification_plan(snapshot): readonly PlannedCheck[] {
    if (snapshot.schema !== ACTION_SNAPSHOT_SCHEMA) return [];
    if (snapshot.payload_schema !== NOTION_CREATE_PAGE_PAYLOAD_SCHEMA) return [];
    const p: Obj = snapshot.payload;
    const parent = parentOf(p.parent);
    if (parent === null || !validTitle(p.title)) return [];
    const properties: Record<string, NotionPropertyValue> = {};
    if (p.properties !== undefined) {
      if (!isObj(p.properties)) return [];
      for (const [name, v] of Object.entries(p.properties)) {
        const e = plainFieldValue(v);
        if (e === null) return [];
        properties[name] = e;
      }
    }
    const params: NotionCreatedPageReadParams = {
      provider: "notion",
      parent,
      title: p.title,
      properties,
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = notionCreatePageAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as NotionCreatedPageReadParams;
    const read = await (
      port as (req: NotionCreatedPageReadRequest) => Promise<ConnectorRead<NotionCreatedPageObject>>
    )({ provider: "notion", operation: "created_page", params, action_id: ctx.action_id });
    const judged = judgeNotionCreatedPage(params, read);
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
  o: NotionCreatedPageObject | null,
  extra: { failed?: string; error?: string; checked?: number } = {},
) => ({
  provider: "notion",
  verdict,
  // The creation time never moves after the write: one page verifies one action (F1c §4.6).
  object_id: o === null ? null : `${o.id}@${o.created_time}`,
  object_status: o === null ? null : o.archived || o.in_trash ? "archived" : "active",
  created_at: o?.created_time ?? null,
  // A count only: never the title, a property name or a value (customer content, F1c §4).
  properties_checked: extra.checked === undefined ? null : String(extra.checked),
  failed: extra.failed ?? null,
  error: extra.error ?? null,
});

const minute = (iso: unknown): number => Math.floor(parseTime(iso) / 60_000);

const KINDS = ["string", "number", "boolean"] as const;
/** A plan or an answer is data from storage or a port: its kind is checked, not assumed. */
const isParentKind = (k: unknown): boolean => k === "page" || k === "database";
const validValue = (v: unknown): v is NotionPropertyValue =>
  isObj(v as Json) &&
  (KINDS as readonly string[]).includes((v as NotionPropertyValue).kind) &&
  typeof (v as NotionPropertyValue).value === "string";

const validPlan = (
  p: Partial<NotionCreatedPageReadParams> | null,
): p is NotionCreatedPageReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "notion" &&
  p.parent !== undefined &&
  isParentKind(p.parent.kind) &&
  typeof p.parent.id === "string" &&
  UUID.test(p.parent.id) &&
  validTitle(p.title) &&
  isObj(p.properties as unknown as Json) &&
  Object.values(p.properties ?? {}).every(validValue);

/** The shape the port promises; anything else is a broken answer (F1c §4.7). */
const wellFormed = (o: NotionCreatedPageObject): boolean =>
  canonicalId(o.id) === o.id &&
  isObj(o.parent) &&
  isParentKind(o.parent.kind) &&
  canonicalId(o.parent.id) !== null &&
  isTime(o.created_time) &&
  typeof o.archived === "boolean" &&
  typeof o.in_trash === "boolean" &&
  typeof o.title === "string" &&
  isObj(o.properties as unknown as Json) &&
  Object.values(o.properties).every(validValue);

/**
 * What a read of the reported page proves about THIS action (F1c §4, hard rule 6): it is the page
 * the agent reported, under the payload's parent, not archived or in the trash, with the approved
 * title and properties, and created at or after the minute the token was issued (Notion rounds to
 * the minute: a stated one-minute window, as F1 §4a.4). Anything else is a mismatch, never a pass;
 * no answer is `unknown`, never a fail.
 */
export function judgeNotionCreatedPage(
  params: unknown,
  read: ConnectorRead<NotionCreatedPageObject>,
): ConnectorCheckRead {
  const p = params as Partial<NotionCreatedPageReadParams> | null;
  const unknown = (
    error: string,
    o: NotionCreatedPageObject | null = null,
  ): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", o, { error }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("read_truncated");
  const reported = canonicalId(read.context.reported_object_id);
  if (reported === null) return unknown("reported_missing");
  if (read.objects.length === 0) return unknown("item_not_found");
  const [o] = read.objects;
  if (o === undefined || read.objects.length > 1 || !wellFormed(o)) return unknown("malformed");
  if (o.id !== reported) return unknown("malformed");
  // An unreadable token time proves nothing about when the page was made (#1053, hard rule 6).
  const issued = minute(read.context.token_issued_at);
  if (!Number.isFinite(issued)) return unknown("invalid_plan");
  const names = Object.entries(p.properties);
  const checked = names.length + 1; // the title too
  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed, checked }),
  });
  if (o.parent.kind !== p.parent.kind || canonicalId(o.parent.id) !== p.parent.id)
    return mismatch("wrong_parent");
  if (o.archived || o.in_trash) return mismatch("status");
  if (o.title !== p.title) return mismatch("title");
  for (const [name, want] of names) {
    const got = Object.hasOwn(o.properties, name) ? o.properties[name] : undefined;
    if (got === undefined || got.kind !== want.kind || got.value !== want.value)
      return mismatch("properties");
  }
  if (minute(o.created_time) < issued) return mismatch("object_older_than_token");
  return { result: "pass", evidence: evidence("pass", o, { checked }) };
}
