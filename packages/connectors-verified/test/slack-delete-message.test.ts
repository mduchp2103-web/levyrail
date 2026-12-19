// ADR-020 §3.2, §6 item 4: `slack.delete_message`, the reverse of `slack.post_message`. Pure. The
// read is `conversations.history` at exactly the message's `ts` (`latest`, `inclusive`, `limit=1`),
// so the judge sees at most the newest message at or before it. An absence passes; a read error
// never does (hard rule 6).
import {
  AdapterPayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  createRegistry,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_PORT,
  type ConnectorRead,
  SLACK_DELETE_MESSAGE_ERROR_CODES,
  SLACK_TS,
  type SlackMessageStateObject,
  type SlackMessageStateReadRequest,
  judgeSlackDeletedMessage as judge,
  slackDeleteMessageAdapter as adapter,
  slackPostMessageAdapter,
} from "../src/index.js";

const never = (): never => {
  throw new Error("expected a value");
};

const CHANNEL = "C0123456789";
const TS = "1766052000.123456";
const ACCT = "11111111-1111-4111-8111-111111111111";
const ok = { channel: CHANNEL, ts: TS };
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

describe("slack.delete_message is a reverse type (ADR-020 §3.1, amendment A1)", () => {
  it("is undo-only: the registry says so for it, and not for its forward type", () => {
    expect(adapter.undo_only).toBe(true);
    const reg = createRegistry([slackPostMessageAdapter, adapter]);
    expect(reg.undoOnly("slack.delete_message")).toBe(true);
    expect(reg.undoOnly("slack.post_message")).toBe(false);
    // The marker does not hide it: the worker and the undo path still resolve it.
    expect(reg.resolve("slack.delete_message", "delegated")).toBe(adapter);
    expect(reg.resolve("slack.delete_message", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    expect(adapter.capabilities).toEqual({
      execute: false,
      observe: true,
      verify: true,
      report_cost: false,
    });
  });
});

describe("slack.delete_message prepare", () => {
  it("accepts the channel, the ts and an optional account, and names schema, target and host", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.slack_delete_message.v1",
      payload: ok,
      target: { host: "slack.com", url: "https://slack.com/api/chat.delete" },
    });
    expect(prepare({ ...ok, account: ACCT }).payload).toEqual({ ...ok, account: ACCT });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, extra: 1 })).toBe("unknown_field $.extra");
    expect(refused({ ...ok, text_sha256: "a".repeat(64) })).toBe("unknown_field $.text_sha256");
    expect(refused({ ts: TS })).toBe("missing_field $.channel");
    expect(refused({ channel: CHANNEL })).toBe("missing_field $.ts");
    for (const bad of ["general", "#general", "c0123456789", "U0123456789", `${CHANNEL}/x`, 5])
      expect(refused({ ...ok, channel: bad }), String(bad)).toBe("invalid_channel $.channel");
    for (const bad of ["acct_1", "ABCDEF01-1111-4111-8111-111111111111", 5, ""])
      expect(refused({ ...ok, account: bad }), String(bad)).toBe("invalid_account $.account");
  });

  it("the ts is Slack's exact form: ten digits, a dot, six digits", () => {
    for (const bad of [
      "1766052000",
      "1766052000.12345",
      "1766052000.1234567",
      "0766052000.123456",
      "176605200.123456",
      "1766052000.123456 ",
      "1766052000,123456",
      "../1766052000.123456",

      "",
      null,
    ])
      expect(refused({ ...ok, ts: bad }), String(bad)).toBe("invalid_ts $.ts");
    expect(SLACK_TS.test("9999999999.999999")).toBe(true);
  });

  it("its closed list is the forward type's codes for the same fields, and the ts", () => {
    expect([...SLACK_DELETE_MESSAGE_ERROR_CODES].sort()).toEqual(
      ["invalid_account", "invalid_channel", "invalid_ts", "missing_field", "unknown_field"].sort(),
    );
  });

  it("the estimate is a declared 0: nothing is spent", () => {
    const known = (amount_micros: string) =>
      ({ state: "known", amount_micros, currency: "USD", basis: "customer_estimate" }) as const;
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
});

const snap = (payload: unknown = ok) => {
  const p = prepare(payload);
  return actionSnapshot({
    action_type: "slack.delete_message",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-20T00:00:00Z",
  }).snapshot;
};

describe("slack.delete_message plan", () => {
  it("reads the payload's channel at its ts, the account aside", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      { check: "connector_read", params: { provider: "slack", channel: CHANNEL, ts: TS } },
    ]);
    expect(adapter.verification_plan(snap({ ...ok, account: ACCT }))[0]?.params).toEqual({
      provider: "slack",
      channel: CHANNEL,
      ts: TS,
    });
  });

  it("no plan from another schema or a payload of another form", () => {
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
    expect(
      adapter.verification_plan({ ...snap(), payload: { channel: CHANNEL, ts: "1" } }),
    ).toEqual([]);
    expect(adapter.verification_plan({ ...snap(), payload: { channel: "x", ts: TS } })).toEqual([]);
  });
});

const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
const msg = (o: Partial<SlackMessageStateObject> = {}): SlackMessageStateObject => {
  const channel = o.channel ?? CHANNEL;
  const ts = o.ts ?? TS;
  return { id: `${channel}:${ts}`, channel, ts, tombstone: false, ...o };
};
const answer = (
  objects: readonly unknown[],
  truncated = false,
): ConnectorRead<SlackMessageStateObject> => ({
  result: "ok",
  context: { token_issued_at: "2026-12-18T10:00:00.000Z", reported_object_id: null },
  objects: objects as SlackMessageStateObject[],
  truncated,
});

describe("what a read proves (ADR-020 §3.2)", () => {
  it("passes when Slack has no message at or before the ts, keyed by the original's id", () => {
    const r = judge(plan(), answer([]));
    expect(r).toEqual({
      result: "pass",
      evidence: {
        provider: "slack",
        verdict: "pass",
        // the original's object: the database keys an undo's evidence as `<object_id>#undo`
        object_id: `${CHANNEL}:${TS}`,
        object_status: "absent",
        // an absence has no time (§3.2 (d)): nothing is claimed about when
        posted_at: null,
        failed: null,
        error: null,
      },
    });
  });

  it("an older message as the newest at or before the ts is an absence too", () => {
    const r = judge(plan(), answer([msg({ ts: "1766051999.999999" })]));
    expect(r.result).toBe("pass");
    expect(r.evidence).toMatchObject({ object_id: `${CHANNEL}:${TS}`, object_status: "absent" });
  });

  it("the message as a tombstone (deleted, it had replies) passes", () => {
    const r = judge(plan(), answer([msg({ tombstone: true })]));
    expect(r.result).toBe("pass");
    expect(r.evidence).toMatchObject({ verdict: "pass", object_status: "tombstone" });
  });

  it("the message still there is a mismatch on status: positive evidence it was not deleted", () => {
    const r = judge(plan(), answer([msg()]));
    expect(r).toEqual({
      result: "fail",
      evidence: {
        provider: "slack",
        verdict: "mismatch",
        object_id: `${CHANNEL}:${TS}`,
        object_status: "present",
        posted_at: null,
        failed: "status",
        error: null,
      },
    });
  });

  it("a read error is unknown, never an absence", () => {
    for (const code of [
      "read_failed",
      "no_credential",
      "provider_unavailable",
      "scope_missing",
    ] as const) {
      const r = judge(plan(), { result: "unavailable", code });
      expect(r.result, code).toBe("unknown");
      expect(r.evidence, code).toMatchObject({ verdict: "unknown", error: code, object_id: null });
    }
    expect(judge(plan(), answer([], true)).evidence).toMatchObject({ error: "list_truncated" });
    // a port that sets `truncated` for this read never gets a verdict, whatever it found
    for (const objects of [[msg()], [msg({ tombstone: true })], [msg({ ts: "1766051999.000001" })]])
      expect(judge(plan(), answer(objects, true)).evidence).toMatchObject({
        verdict: "unknown",
        error: "list_truncated",
      });
  });

  it("an answer that is not the read the plan names is unknown / malformed", () => {
    const cases: [string, unknown[]][] = [
      ["two messages", [msg(), msg({ ts: "1766051999.000001" })]],
      ["another channel", [msg({ channel: "C9999999999" })]],
      ["a newer message than the ts", [msg({ ts: "1766052000.123457" })]],
      ["an id that is not channel:ts", [{ ...msg(), id: "C0123456789:1" }]],
      ["a ts of another form", [msg({ ts: "1766052000.1" })]],
      ["no tombstone flag", [{ id: `${CHANNEL}:${TS}`, channel: CHANNEL, ts: TS }]],
      ["a tombstone flag as text", [{ ...msg(), tombstone: "true" }]],
      ["null", [null]],
      ["a string", ["x"]],
    ];
    for (const [name, objects] of cases) {
      const r = judge(plan(), answer(objects));
      expect(r.result, name).toBe("unknown");
      expect(r.evidence, name).toMatchObject({ error: "malformed", object_id: null });
    }
  });

  it("a plan of another form proves nothing", () => {
    for (const bad of [
      null,
      {},
      { provider: "slack", channel: CHANNEL },
      { provider: "slack", channel: CHANNEL, ts: "1" },
      { provider: "slack", channel: "#general", ts: TS },
      { provider: "notion", channel: CHANNEL, ts: TS },
    ])
      expect(judge(bad, answer([])).evidence, JSON.stringify(bad)).toMatchObject({
        verdict: "unknown",
        error: "invalid_plan",
      });
  });
});

describe("observe_result (ADR-007 §2.4)", () => {
  const observe = async (c: Parameters<NonNullable<typeof adapter.observe_result>>[0]) =>
    (await adapter.observe_result?.(c)) ?? never();
  const ctx = (port: unknown) => ({
    snapshot: snap(),
    action_id: "u1",
    ports: { [CONNECTOR_READ_PORT]: port },
  });
  const portOf = (r: ConnectorRead<SlackMessageStateObject>) => {
    const calls: SlackMessageStateReadRequest[] = [];
    const port = (req: SlackMessageStateReadRequest) => {
      calls.push(req);
      return Promise.resolve(r);
    };
    return { port, calls };
  };

  it("makes the one read at the ts and is present on an absence, with the original's id", async () => {
    const { port, calls } = portOf(answer([]));
    const r = await observe(ctx(port) as never);
    expect(calls).toEqual([
      {
        provider: "slack",
        operation: "message_at",
        params: { provider: "slack", channel: CHANNEL, ts: TS },
        action_id: "u1",
      },
    ]);
    expect(r).toMatchObject({ kind: "present", external_action_id: `${CHANNEL}:${TS}` });
  });

  it("is present on a tombstone too", async () => {
    expect(
      await observe(ctx(portOf(answer([msg({ tombstone: true })])).port) as never),
    ).toMatchObject({ kind: "present", external_action_id: `${CHANNEL}:${TS}` });
  });

  it("is not seen while the message is there, and inconclusive on a read error or no port", async () => {
    expect(await observe(ctx(portOf(answer([msg()])).port) as never)).toMatchObject({
      kind: "not_seen",
    });
    expect(
      await observe(ctx(portOf({ result: "unavailable", code: "read_failed" }).port) as never),
    ).toEqual({ kind: "inconclusive", code: "read_failed" });
    expect(
      await observe(ctx(portOf(answer([msg({ channel: "C9999999999" })])).port) as never),
    ).toEqual({ kind: "inconclusive", code: "malformed" });
    expect(await observe(ctx(undefined) as never)).toEqual({
      kind: "inconclusive",
      code: "no_port",
    });
  });
});
