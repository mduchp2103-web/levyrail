// ADR-028 §2.2, §2.3 (spec §4.19): the body a receiver gets and the event-id rule (AC-B1, AC-E3
// at the contract), and the SDKs' agreement with them. A field cannot be added by accident: every
// type is strict, and no body can carry the marker of a payload, host, cost, agent, note or address.
import { readFileSync } from "node:fs";
import {
  WEBHOOK_BODY_MAX_BYTES,
  WEBHOOK_BODY_SCHEMA,
  WEBHOOK_EVENT_ID_PREFIX,
  WebhookBody,
  WebhookReceiptUrl,
  webhookEventId,
} from "../../packages/contracts/src/api/webhook-body.js";
import {
  WEBHOOK_EVENT_TYPES,
  WebhookEventId,
} from "../../packages/contracts/src/api/webhook-endpoints.js";
import { WEBHOOK_SCHEMA, WEBHOOK_TOLERANCE_SECONDS } from "../../packages/sdk-ts/src/webhook.js";
import { describe, expect, it } from "vitest";

const ACTION = "01900000-0000-7000-8000-0000000000a1";
const EVENT = "01900000-0000-7000-8000-0000000000e1";
const SWITCH = "01900000-0000-7000-8000-0000000000c1";
const ORG = "01900000-0000-7000-8000-0000000000b1";
const RECEIPT = `https://app.levyrail.com/actions/${ACTION}/receipt`;
const AT = "2026-12-16T14:00:10.000Z";
const head = (type: string, id: string) => ({
  schema: "levyrail.webhook.v1",
  id,
  type,
  occurred_at: AT,
});
const act = (type: string, id: string, state: string) => ({
  ...head(type, id),
  action_id: ACTION,
  action_type: "cms.publish_post",
  state,
  receipt_url: RECEIPT,
});

/** One body of each type, with every field the type allows (§2.3). */
const BODIES: Record<string, Record<string, unknown>> = {
  "action.approval_requested": act("action.approval_requested", `approval:${ACTION}`, "PENDING"),
  "action.authorization": act("action.authorization", `authorization:${EVENT}`, "AUTHORIZED"),
  "action.execution": act("action.execution", `execution:${EVENT}`, "SUCCEEDED"),
  "action.verification": act("action.verification", `verification:${EVENT}`, "VERIFIED"),
  "action.verification_mismatch": {
    ...head("action.verification_mismatch", `mismatch:${ACTION}`),
    action_id: ACTION,
    claimed_by: "report",
    failed_checks: ["title_matches"],
    receipt_url: RECEIPT,
  },
  "kill_switch.changed": {
    ...head("kill_switch.changed", `kill_switch:${SWITCH}:${ORG}`),
    kill_switch_id: SWITCH,
    scope: "global",
    state: "on",
  },
  "webhook.ping": head("webhook.ping", `ping:${EVENT}`),
};
/** The allowlist of §2.3, by type, beside the four fields of every body. */
const ALLOWED: Record<string, readonly string[]> = {
  "action.approval_requested": ["action_id", "action_type", "state", "receipt_url"],
  "action.authorization": ["action_id", "action_type", "state", "receipt_url"],
  "action.execution": ["action_id", "action_type", "state", "receipt_url"],
  "action.verification": ["action_id", "action_type", "state", "receipt_url"],
  "action.verification_mismatch": ["action_id", "claimed_by", "failed_checks", "receipt_url"],
  "kill_switch.changed": ["kill_switch_id", "scope", "state"],
  "webhook.ping": [],
};
const ok = (b: unknown) => WebhookBody.safeParse(b).success;

describe("AC-B1: the body of each type", () => {
  it("covers every type an endpoint may list, and the ping", () => {
    expect(Object.keys(BODIES).sort()).toEqual([...WEBHOOK_EVENT_TYPES, "webhook.ping"].sort());
    expect(Object.keys(WEBHOOK_EVENT_ID_PREFIX).sort()).toEqual(Object.keys(BODIES).sort());
  });

  it("has exactly the allowlisted keys, and parses", () => {
    for (const [type, body] of Object.entries(BODIES)) {
      expect(ok(body), type).toBe(true);
      expect(Object.keys(body).sort(), type).toEqual(
        ["schema", "id", "type", "occurred_at", ...(ALLOWED[type] ?? [])].sort(),
      );
    }
  });

  it("refuses any other field: payload, content, host, cost, agent, note, address, error", () => {
    const markers = {
      payload: { title: "MARKER" },
      content: "MARKER",
      title: "MARKER",
      target_host: "marker.example.com",
      url: "https://marker.example.com/",
      cost: { amount_micros: "1", currency: "USD" },
      agent_name: "MARKER",
      user_email: "marker@example.com",
      note: "MARKER",
      error: "MARKER",
      org_id: ORG,
    };
    for (const [type, body] of Object.entries(BODIES))
      for (const [k, v] of Object.entries(markers))
        expect(ok({ ...body, [k]: v }), `${type} + ${k}`).toBe(false);
  });

  it("stays within 4 KiB at the largest values each type allows", () => {
    const long = (n: number) => "a" + "b".repeat(n - 1);
    const largest = {
      ...BODIES,
      "action.execution": {
        ...BODIES["action.execution"],
        action_type: `${long(32)}.${long(64)}`,
        receipt_url: "https://" + "h".repeat(512 - 8),
      },
      "action.verification_mismatch": {
        ...BODIES["action.verification_mismatch"],
        failed_checks: Array.from(
          { length: 32 },
          (_, i) => `c${String(i).padStart(2, "0")}${long(61)}`,
        ),
        receipt_url: "https://" + "h".repeat(512 - 8),
      },
    };
    for (const [type, body] of Object.entries(largest)) {
      expect(ok(body), type).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(body)), type).toBeLessThanOrEqual(
        WEBHOOK_BODY_MAX_BYTES,
      );
    }
    const mismatch = BODIES["action.verification_mismatch"];
    expect(
      ok({ ...mismatch, failed_checks: Array.from({ length: 33 }, (_, i) => `c${String(i)}`) }),
    ).toBe(false);
  });

  it("an approval request is PENDING; each action type has its own states", () => {
    const states = (type: string) => (s: string) => ok({ ...BODIES[type], state: s });
    expect(states("action.approval_requested")("AUTHORIZED")).toBe(false);
    for (const s of ["AUTHORIZED", "DENIED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"])
      expect(states("action.authorization")(s), s).toBe(true);
    expect(states("action.authorization")("PENDING")).toBe(false);
    for (const s of ["SUCCEEDED", "FAILED", "UNKNOWN"])
      expect(states("action.execution")(s), s).toBe(true);
    expect(states("action.execution")("RUNNING")).toBe(false);
    for (const s of ["VERIFIED", "FAILED", "UNKNOWN"])
      expect(states("action.verification")(s), s).toBe(true);
    expect(states("action.verification")("NOT_CHECKED")).toBe(false);
    expect(states("kill_switch.changed")("active")).toBe(false);
  });

  it("a mismatch names closed checks, each once, never a value", () => {
    const m = BODIES["action.verification_mismatch"];
    expect(ok({ ...m, failed_checks: [] })).toBe(false);
    expect(ok({ ...m, failed_checks: ["title_matches", "title_matches"] })).toBe(false);
    expect(ok({ ...m, failed_checks: ["Title was: MARKER"] })).toBe(false);
    expect(ok({ ...m, claimed_by: "agent" })).toBe(false);
    expect(ok({ ...m, recorded_at: AT })).toBe(false);
  });
});

describe("the receipt address (AC-B2 at the contract)", () => {
  it("is https, or http://localhost, with no user, query or fragment", () => {
    const r = (v: string) => WebhookReceiptUrl.safeParse(v).success;
    expect(r(RECEIPT)).toBe(true);
    expect(r(`http://localhost:5173/actions/${ACTION}/receipt`)).toBe(true);
    for (const bad of [
      `http://app.levyrail.com/actions/${ACTION}/receipt`,
      `${RECEIPT}?token=x`,
      `${RECEIPT}?`,
      `${RECEIPT}#x`,
      `https://user@app.levyrail.com/actions/${ACTION}/receipt`,
      `https://@app.levyrail.com/x`,
      "https://" + "h".repeat(512 - 7),
      "javascript:alert(1)",
      "not a url",
    ])
      expect(r(bad), bad).toBe(false);
  });
});

describe("AC-E3 at the contract: the event id", () => {
  it("follows §2.2's table and has no `.` and no space", () => {
    expect(webhookEventId("action.approval_requested", ACTION)).toBe(`approval:${ACTION}`);
    expect(webhookEventId("action.authorization", EVENT)).toBe(`authorization:${EVENT}`);
    expect(webhookEventId("action.execution", EVENT)).toBe(`execution:${EVENT}`);
    expect(webhookEventId("action.verification", EVENT)).toBe(`verification:${EVENT}`);
    expect(webhookEventId("action.verification_mismatch", ACTION)).toBe(`mismatch:${ACTION}`);
    expect(webhookEventId("kill_switch.changed", SWITCH, ORG)).toBe(`kill_switch:${SWITCH}:${ORG}`);
    expect(webhookEventId("webhook.ping", EVENT)).toBe(`ping:${EVENT}`);
    for (const body of Object.values(BODIES)) {
      expect(String(body["id"])).not.toMatch(/[.\s]/);
      expect(WebhookEventId.safeParse(body["id"]).success).toBe(true);
    }
  });

  it("gives two orgs two ids for one global switch", () => {
    const other = "01900000-0000-7000-8000-0000000000b2";
    expect(webhookEventId("kill_switch.changed", SWITCH, ORG)).not.toBe(
      webhookEventId("kill_switch.changed", SWITCH, other),
    );
  });

  it("refuses a missing or stray org id and a malformed row id", () => {
    expect(() => webhookEventId("kill_switch.changed", SWITCH)).toThrow(RangeError);
    expect(() => webhookEventId("action.execution", EVENT, ORG)).toThrow(RangeError);
    expect(() => webhookEventId("action.execution", EVENT.toUpperCase())).toThrow(RangeError);
    expect(() => webhookEventId("action.execution", "a.b")).toThrow(RangeError);
  });

  it("must match the body's type and row", () => {
    const exec = BODIES["action.execution"];
    expect(ok({ ...exec, id: `verification:${EVENT}` })).toBe(false);
    const approval = BODIES["action.approval_requested"];
    expect(ok({ ...approval, id: `approval:${EVENT}` })).toBe(false);
    const kill = BODIES["kill_switch.changed"];
    expect(ok({ ...kill, id: `kill_switch:${EVENT}:${ORG}` })).toBe(false);
  });
});

describe("the SDKs agree with the contract", () => {
  it("name the same schema and the 5-minute tolerance", () => {
    expect(WEBHOOK_SCHEMA).toBe(WEBHOOK_BODY_SCHEMA);
    expect(WEBHOOK_TOLERANCE_SECONDS).toBe(300);
    const py = readFileSync(
      new URL("../../sdks/python/src/levyrail/_webhook.py", import.meta.url),
      "utf8",
    );
    expect(py).toContain(`WEBHOOK_SCHEMA = "${WEBHOOK_BODY_SCHEMA}"`);
    expect(py).toContain("WEBHOOK_TOLERANCE_SECONDS = 300");
  });

  it("the valid vector's body is a body of the contract", () => {
    const v = JSON.parse(
      readFileSync(new URL("./fixtures/webhooks/vectors.json", import.meta.url), "utf8"),
    ) as { cases: { name: string; body?: string }[] };
    const valid = v.cases.find((c) => c.name === "a v1 event signed with the secret");
    expect(ok(JSON.parse(valid?.body ?? "null"))).toBe(true);
  });
});
