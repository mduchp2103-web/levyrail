// ADR-020 §3.2: the evidence the Slack reverse judge gives is a valid receipt, for every verdict.
// Each judge output, completed as the worker stores it, is run through `ActionReceiptV1`: a pass
// VERIFIED, a mismatch FAILED, an unknown UNKNOWN. A pass and a mismatch name the original's
// message as their object, so the evidence key is `<channel>:<ts>#undo` (migration 0149).
import {
  type ConnectorRead,
  type SlackMessageStateObject,
  judgeSlackDeletedMessage as judge,
  slackDeleteMessageAdapter,
} from "../../packages/connectors-verified/src/index.js";
import { ActionReceiptV1 } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ACTION = "01900000-0000-7000-8000-0000000000aa";
const ID = "01900000-0000-7000-8000-000000000001";
const ID2 = "01900000-0000-7000-8000-000000000002";
const T = "2026-12-18T10:00:50Z";
const T2 = "2026-12-18T10:10:00Z";
const TOKEN = "2026-12-18T10:00:40.000Z";
const H = "a".repeat(64);
const HOST = "slack.com";

const event = (seq: number, axis: string, from: string, to: string, source: string) => ({
  seq,
  axis,
  from,
  to,
  actor: { kind: source === "approval" ? "user" : "system", id: source === "approval" ? ID : null },
  source,
  reason: null,
  occurred_at: T,
});
const money = (micros: string, basis: string) => ({ state: "known", amount_micros: micros, basis });
const na = (note: string) => ({ state: "not_applicable", note });
const cost = {
  currency: "USD",
  lines: [
    {
      kind: "action",
      operation_id: ID,
      cost_status: "METERED",
      amount: money("0", "customer_reported"),
      estimated: money("0", "customer_estimate"),
      reserved: na("settled"),
      metered: money("0", "customer_reported"),
      reconciled: na("no_billing_source"),
    },
  ],
  total: { state: "known", amount_micros: "0" },
};

/** The receipt of a delegated Slack delete that SUCCEEDED and was read once. */
function receipt(type: string, evidence: Record<string, unknown>, result: string) {
  const status = { pass: "VERIFIED", fail: "FAILED", unknown: "UNKNOWN" }[result] ?? "?";
  return {
    schema: "levyrail.receipt.v1",
    receipt_id: `rcpt_${ACTION}`,
    action_id: ACTION,
    workflow_id: null,
    type,
    execution_mode: "delegated",
    sandbox: false,
    evidence_level: status === "VERIFIED" ? "verified" : "self_reported",
    target: { kind: "generic", host: HOST, url: `https://${HOST}/api/chat.delete` },
    snapshot: {
      schema: "levyrail.action.v1",
      hash: H,
      content: {
        schema: "levyrail.action.v1",
        action_type: type,
        execution_mode: "delegated",
        org_id: ID,
        client_id: ID,
        agent_id: ID2,
        payload_schema: `levyrail.${type.replace(".", "_")}.v1`,
        payload: { summary: "x" },
        target: { host: HOST, url: `https://${HOST}/api/chat.delete` },
        estimate: { amount_micros: "0", currency: "USD", basis: "customer_estimate" },
        expires_at: T2,
      },
    },
    policy: {
      version: 3,
      decision: "REQUIRE_APPROVAL",
      matched_rules: ["ask-for-undo"],
      document_hash: H,
    },
    authorization: {
      status: "AUTHORIZED",
      expires_at: T2,
      approval: {
        decision: "approve",
        snapshot_hash: H,
        approver: { user_id: ID, display_name: "Ada" },
        decided_at: T,
      },
    },
    execution: {
      status: "SUCCEEDED",
      closed_at: T,
      reconciliation_pending: false,
      manual_check_required: false,
      attempts: [],
      report: { outcome: "succeeded", late: false, external_action_id: null, reported_at: T },
      token: { issued_at: TOKEN, expires_at: T2, state: "redeemed" },
    },
    verification: {
      status,
      planned_checks: ["connector_read"],
      results: [
        {
          result_id: ID2,
          check: "connector_read",
          result,
          checked_at: T,
          // the stored evidence as the receipt carries it: the worker adds the read's time
          // (`fetched_at`), and the receipt's projection (apps/api/src/receipt-json.ts) the
          // fields no Slack read fills, as null
          evidence: {
            fetched_at: T,
            amount_minor: null,
            currency: null,
            created_at: null,
            last_edited_time: null,
            submitted_at: null,
            downloaded_at: null,
            errors_count: null,
            warnings_count: null,
            properties_checked: null,
            matched_by: null,
            ...evidence,
          },
        },
      ],
    },
    cost,
    events: [
      event(1, "authorization", "PENDING", "AUTHORIZED", "approval"),
      event(2, "execution", "NOT_STARTED", "DISPATCHING", "token"),
      event(3, "execution", "DISPATCHING", "SUCCEEDED", "report"),
      event(4, "verification", "NOT_CHECKED", status, "verifier"),
    ],
  };
}

const CHANNEL = "C0123456789";
const TS = "1766052000.123456";
const msg = (o: Partial<SlackMessageStateObject> = {}): SlackMessageStateObject => {
  const channel = o.channel ?? CHANNEL;
  const ts = o.ts ?? TS;
  return { id: `${channel}:${ts}`, channel, ts, tombstone: false, ...o };
};
const read = (objects: unknown[], truncated = false): ConnectorRead<SlackMessageStateObject> => ({
  result: "ok",
  context: { token_issued_at: TOKEN, reported_object_id: null },
  objects: objects as SlackMessageStateObject[],
  truncated,
});
const plan = { provider: "slack", channel: CHANNEL, ts: TS };

describe("every verdict of the Slack reverse judge is a valid receipt", () => {
  const cases: [string, ConnectorRead<SlackMessageStateObject>, string][] = [
    ["pass: no message at or before the ts", read([]), "pass"],
    ["pass: only an older message", read([msg({ ts: "1766051999.000001" })]), "pass"],
    ["pass: a tombstone", read([msg({ tombstone: true })]), "pass"],
    ["mismatch: the message is still there", read([msg()]), "fail"],
    ["unknown: a read error", { result: "unavailable", code: "read_failed" }, "unknown"],
    ["unknown: truncated", read([], true), "unknown"],
    ["unknown: another channel", read([msg({ channel: "C9999999999" })]), "unknown"],
    ["unknown: a newer message", read([msg({ ts: "1766052000.123457" })]), "unknown"],
  ];

  it.each(cases)("%s", (_why, answer, expected) => {
    const r = judge(plan, answer);
    expect(r.result).toBe(expected);
    const v = receipt("slack.delete_message", r.evidence, r.result);
    expect(ActionReceiptV1.safeParse(v).error?.issues).toBeUndefined();
  });

  it("names the reverse type, so the receipt reads it through Slack", () => {
    expect(slackDeleteMessageAdapter.types).toEqual(["slack.delete_message"]);
  });
});
