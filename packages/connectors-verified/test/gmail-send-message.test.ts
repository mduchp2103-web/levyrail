// docs/debut/f1-connectors-spec.md §2, §9 D5: `gmail.send_message`. At the debut Gmail has no live
// read: the adapter prepares and estimates, and has no verification plan, so an action of this type
// can end `self_reported` and never `VERIFIED` (hard rule 6). The body is only ever its SHA-256.
import {
  AdapterPayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  createRegistry,
  effectiveCapabilities,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  GMAIL_SEND_MESSAGE_ERROR_CODES,
  gmailSendMessageAdapter as adapter,
  stripeRefundAdapter,
} from "../src/index.js";

const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const HASH = "c".repeat(64);
const ok = { to: ["ana@example.com"], subject: "Your invoice", body_sha256: HASH };
const prepare = (payload: unknown) => adapter.prepare(canonicalPayload(payload));
const refused = (payload: unknown): string => {
  try {
    prepare(payload);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
    throw e;
  }
  throw new Error("expected a refusal, but the payload was accepted");
};

describe("gmail.send_message prepare", () => {
  it("accepts the payload and names schema, target and host", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.gmail_send_message.v1",
      payload: ok,
      target: {
        host: "gmail.googleapis.com",
        url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      },
    });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, body: "hello" })).toBe("unknown_field $.body");
    expect(refused({ ...ok, account: "x" })).toBe("unknown_field $.account"); // no account at the debut
    expect(refused(omit(ok, "to"))).toBe("missing_field $.to");
    expect(refused(omit(ok, "subject"))).toBe("missing_field $.subject");
    expect(refused(omit(ok, "body_sha256"))).toBe("missing_field $.body_sha256");
  });

  it("recipients: 1 to 20 plain addresses, none twice, no display name, no list separator", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `u${i}@example.com`);
    expect(prepare({ ...ok, to: many(20) })).toBeDefined();
    expect(refused({ ...ok, to: many(21) })).toBe("invalid_to $.to");
    expect(refused({ ...ok, to: [] })).toBe("invalid_to $.to");
    for (const bad of [
      "ana",
      "ana@",
      "@example.com",
      "ana@example",
      "Ana <ana@example.com>",
      "a b@example.com",
      "ana@example.com, bob@example.com",
      "ana@@example.com",
      "ana@exa mple.com",
      `${"x".repeat(65)}@example.com`,
      "",
      7,
    ])
      expect(refused({ ...ok, to: [bad] }), String(bad)).toBe("invalid_to $.to[0]");
    expect(refused({ ...ok, to: ["ana@example.com", "ANA@example.com"] })).toBe(
      "invalid_to $.to[1]",
    );
    expect(refused({ ...ok, to: "ana@example.com" })).toBe("invalid_to $.to");
  });

  it("the subject is 1 to 200 readable characters on one line", () => {
    expect(prepare({ ...ok, subject: "é".repeat(200) })).toBeDefined();
    for (const bad of ["", "   ", "x".repeat(201), "two\nlines", "nul\u0000", 5])
      expect(refused({ ...ok, subject: bad }), JSON.stringify(bad)).toBe(
        "invalid_subject $.subject",
      );
  });

  it("the body is only ever its SHA-256: 64 lower-case hex characters", () => {
    for (const bad of ["c".repeat(63), "C".repeat(64), "z".repeat(64), "hello", "", 5])
      expect(refused({ ...ok, body_sha256: bad }), String(bad)).toBe(
        "invalid_body_hash $.body_sha256",
      );
  });

  it("every code it can raise is in the published closed list", () => {
    expect([...GMAIL_SEND_MESSAGE_ERROR_CODES].sort()).toEqual(
      [
        "invalid_body_hash",
        "invalid_subject",
        "invalid_to",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

const snap = () => {
  const p = prepare(ok);
  return actionSnapshot({
    action_type: "gmail.send_message",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-06T00:00:00Z",
  }).snapshot;
};

describe("gmail.send_message estimate, plan and registry", () => {
  const known = (amount_micros: string) =>
    ({ state: "known", amount_micros, currency: "USD", basis: "customer_estimate" }) as const;

  it("the estimate is a declared 0 (spec §2a); more or none is refused", () => {
    expect(adapter.estimate(prepare(ok), known("0"))).toEqual(known("0"));
    for (const [declared, code] of [
      [known("1"), "invalid_estimate"],
      [null, "estimate_required"],
    ] as const) {
      try {
        adapter.estimate(prepare(ok), declared);
        throw new Error(`expected ${code}`);
      } catch (e) {
        expect((e as SnapshotError).code).toBe(code);
      }
    }
  });

  it("has no verification plan and no capability to observe or verify: self_reported only (D5)", () => {
    expect(adapter.verification_plan(snap())).toEqual([]);
    expect(adapter.capabilities).toEqual({
      execute: false,
      observe: false,
      verify: false,
      report_cost: false,
    });
    expect(effectiveCapabilities(adapter, snap())).toEqual({
      execute: false,
      observe: false,
      verify: false,
      report_cost: false,
    });
    expect("observe_result" in adapter).toBe(false);
  });

  it("registers as a delegated-only adapter", () => {
    const reg = createRegistry([stripeRefundAdapter, adapter]);
    expect(reg.resolve("gmail.send_message", "delegated")).toBe(adapter);
    expect(reg.resolve("gmail.send_message", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
  });
});
