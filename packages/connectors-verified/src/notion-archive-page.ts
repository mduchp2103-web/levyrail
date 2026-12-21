import type { Json } from "@levyrail/contracts";
import {
  ACTION_SNAPSHOT_SCHEMA,
  type Adapter,
  AdapterPayloadError,
  type ObserveResult,
  type PlannedCheck,
} from "@levyrail/actions-core";
import { UUID, isObj, isTime, type Obj, parseTime, zeroCostEstimate } from "./common.js";
import {
  CONNECTOR_CHECK,
  CONNECTOR_READ_PORT,
  type ConnectorCheckRead,
  type ConnectorRead,
  type NotionPageObject,
  type NotionPageReadParams,
  type NotionReadRequest,
} from "./port.js";

export const NOTION_ARCHIVE_PAGE_PAYLOAD_SCHEMA = "levyrail.notion_archive_page.v1";

/**
 * Closed list. The API answers each with `422 invalid_payload`. `invalid_page` is the code
 * `notion.update_page` uses for the same field, so one Notion page id has one code.
 */
export const NOTION_ARCHIVE_PAGE_ERROR_CODES = [
  "unknown_field",
  "missing_field",
  "invalid_page",
  "invalid_account",
] as const;
export type NotionArchivePageErrorCode = (typeof NOTION_ARCHIVE_PAGE_ERROR_CODES)[number];

const fail = (code: NotionArchivePageErrorCode, path: string): never => {
  throw new AdapterPayloadError(code, path);
};

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail("unknown_field", `${path}.${k}`);
}

/**
 * `notion.archive_page` (ADR-020 §3.2): the reverse of `notion.create_page`, proposed only as an
 * undo (§3.1). The agent moves the page it created to the trash with its own Notion token
 * (delegated, as the original); Levyrail reads the page back with the customer's read-only
 * integration and stores the evidence. Nothing is spent: the estimate is a declared `0`.
 *
 * It is not registered with `POST /v1/actions`: a reverse type is accepted only through the undo
 * route (ADR-020 §3.5), which fills `page_id` from the original's evidence.
 */
export const notionArchivePageAdapter: Adapter = {
  types: ["notion.archive_page"],
  modes: ["delegated"],
  // A reverse type (ADR-020 §3.1, A1): only the undo path builds its payload, from the original's
  // evidence. `POST /v1/actions` is to refuse it through `registry.undoOnly`, before `resolve`; the
  // API's registry must not list this adapter before that check exists (acceptance test 22).
  undo_only: true,
  capabilities: { execute: false, observe: true, verify: true, report_cost: false },
  prepare(payload) {
    onlyKeys(payload, ["page_id", "account"], "$");
    if (payload.page_id === undefined) fail("missing_field", "$.page_id");
    const pageId = payload.page_id;
    if (typeof pageId !== "string" || !UUID.test(pageId)) fail("invalid_page", "$.page_id");
    const out: Record<string, Json> = { page_id: pageId as string };
    if (payload.account !== undefined) {
      if (typeof payload.account !== "string" || !UUID.test(payload.account))
        fail("invalid_account", "$.account");
      out.account = payload.account;
    }
    return {
      payload_schema: NOTION_ARCHIVE_PAGE_PAYLOAD_SCHEMA,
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
    if (snapshot.payload_schema !== NOTION_ARCHIVE_PAGE_PAYLOAD_SCHEMA) return [];
    const p = snapshot.payload;
    if (typeof p.page_id !== "string" || !UUID.test(p.page_id)) return [];
    // The empty `properties` is what tells this plan from `notion.update_page`'s (which names at
    // least one); each judge refuses the other's plan as `invalid_plan`.
    // No property is named: the read needs only the id, the trash state and the edit time, and
    // the port then reads no property of the page at all (customer content).
    const params: NotionPageReadParams = {
      provider: "notion",
      page: { id: p.page_id },
      properties: {},
    };
    return [{ check: CONNECTOR_CHECK, params: params as unknown as Json }];
  },
  /** Leaving `UNKNOWN` (ADR-007 §2.4): the same read as the verifier, as `notion.update_page`. */
  async observe_result(ctx): Promise<ObserveResult> {
    const [planned] = notionArchivePageAdapter.verification_plan(ctx.snapshot);
    if (planned === undefined) return { kind: "inconclusive", code: "no_plan" };
    const port = ctx.ports[CONNECTOR_READ_PORT];
    if (typeof port !== "function") return { kind: "inconclusive", code: "no_port" };
    const params = planned.params as unknown as NotionPageReadParams;
    const read = await (
      port as (req: NotionReadRequest) => Promise<ConnectorRead<NotionPageObject>>
    )({ provider: "notion", operation: "page", params, action_id: ctx.action_id });
    const judged = judgeNotionArchivedPage(params, read);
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
  extra: { failed?: string; error?: string } = {},
) => ({
  provider: "notion",
  verdict,
  // The provider's own object, as `notion.update_page`: the edit that moved it to the trash. The
  // database keys an undo's evidence as `<object_id>#undo` (ADR-020 §3.2, migration 0149 `undo_evidence_key`), so it
  // never takes its original's key.
  object_id: o === null ? null : `${o.id}@${o.last_edited_time}`,
  object_status: o === null ? null : o.archived ? "archived" : "active",
  last_edited_time: isTime(o?.last_edited_time) ? o.last_edited_time : null,
  failed: extra.failed ?? null,
  error: extra.error ?? null,
});

const minute = (iso: unknown): number => Math.floor(parseTime(iso) / 60_000);

const validPlan = (p: Partial<NotionPageReadParams> | null): p is NotionPageReadParams =>
  p !== null &&
  typeof p === "object" &&
  p.provider === "notion" &&
  p.page !== undefined &&
  typeof p.page.id === "string" &&
  UUID.test(p.page.id) &&
  isObj(p.properties as unknown as Json) &&
  Object.keys(p.properties ?? {}).length === 0;

/**
 * What a read of the page proves about THIS undo (ADR-020 §3.2, hard rule 6): it is the payload's
 * page, it is in the trash (`archived`: the port folds Notion's `in_trash` into it, so a page in
 * the trash with `archived: false` passes), and it was edited at or after the minute the undo's
 * token was issued (Notion rounds to the minute: the stated one-minute window of F1 §4a.4). A page
 * that was already in the trash before the token proves nothing about this undo. The verdict and
 * reason codes are those of the forward Notion judges. No answer, no page or a broken answer is
 * `unknown`, never a fail.
 */
export function judgeNotionArchivedPage(
  params: unknown,
  read: ConnectorRead<NotionPageObject>,
): ConnectorCheckRead {
  const p = params as Partial<NotionPageReadParams> | null;
  const unknown = (error: string): ConnectorCheckRead => ({
    result: "unknown",
    evidence: evidence("unknown", null, { error }),
  });
  if (!validPlan(p)) return unknown("invalid_plan");
  if (read.result === "unavailable") return unknown(read.code);
  if (read.truncated) return unknown("read_truncated");
  if (read.objects.length === 0) return unknown("page_not_found");
  const [o] = read.objects;
  if (o === undefined || read.objects.length > 1) return unknown("ambiguous");
  // Before any verdict (#1053): a mismatch names its object, whose key carries the edit time.
  if (typeof o.id !== "string" || typeof o.archived !== "boolean") return unknown("malformed");
  const edited = minute(o.last_edited_time);
  if (!Number.isFinite(edited)) return unknown("malformed");
  const issued = minute(read.context.token_issued_at);
  if (!Number.isFinite(issued)) return unknown("invalid_plan");
  const mismatch = (failed: string): ConnectorCheckRead => ({
    result: "fail",
    evidence: evidence("mismatch", o, { failed }),
  });
  if (o.id !== p.page.id) return mismatch("wrong_parent");
  if (!o.archived) return mismatch("status");
  if (edited < issued) return mismatch("object_older_than_token");
  return { result: "pass", evidence: evidence("pass", o) };
}
