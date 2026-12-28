// docs/debut/f1-connectors-spec.md §2, §2a, §4a, §9 D5: `slack.post_message`. Pure; the read is the
// channel history, served by a mock port until a developer account exists. The text is never in the
// payload or the evidence: the agent sends its SHA-256 and the port reads a message as a hash.
import { createHash } from "node:crypto";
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
  SLACK_POST_MESSAGE_ERROR_CODES,
  judgeSlackMessage,
  slackPostMessageAdapter as adapter,
  stripeRefundAdapter,
} from "../src/index.js";
import { type FakeSlackMessage, fakeSlack } from "./support/fake-slack.js";

const never = (): never => {
  throw new Error("expected a value");
};
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const HASH = "a".repeat(64);
const ok = { channel: "C0123456789", text_sha256: HASH, summary: "Weekly report posted" };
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

describe("slack.post_message prepare", () => {
  it("accepts the payload and names schema, target and host", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.slack_post_message.v1",
      payload: ok,
      target: { host: "slack.com", url: "https://slack.com/api/chat.postMessage" },
    });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, text: "hello" })).toBe("unknown_field $.text");
    expect(refused(omit(ok, "channel"))).toBe("missing_field $.channel");
    expect(refused(omit(ok, "text_sha256"))).toBe("missing_field $.text_sha256");
    expect(refused(omit(ok, "summary"))).toBe("missing_field $.summary");
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
  });

  it("the channel is a Slack conversation id, not a name, a link or a user handle", () => {
    for (const ch of ["C0123456789", "G0123456789", "D0123456789"])
      expect(prepare({ ...ok, channel: ch })).toBeDefined();
    for (const bad of [
      "#general",
      "general",
      "c0123456789",
      "C01",
      "U0123456789",
      "C0123456789/x",
      "",
      7,
    ])
      expect(refused({ ...ok, channel: bad }), String(bad)).toBe("invalid_channel $.channel");
  });

  it("the hash of the empty text is refused, never planned and never a pass (F16-15)", () => {
    const EMPTY = createHash("sha256").update("").digest("hex");
    expect(refused({ ...ok, text_sha256: EMPTY })).toBe("invalid_text_hash $.text_sha256");
    const read = {
      result: "ok",
      truncated: false,
      objects: [
        {
          id: `${ok.channel}:1765000100.000000`,
          channel: ok.channel,
          text_sha256: EMPTY,
          posted_at: "2025-12-06T05:48:20.000Z",
        },
      ],
      context: { token_issued_at: "2025-12-06T05:46:40.000Z", reported_object_id: null },
    } as const;
    const plan = (text_sha256: string) => ({ provider: "slack", channel: ok.channel, text_sha256 });
    expect(judgeSlackMessage(plan(EMPTY), read)).toMatchObject({
      result: "unknown",
      evidence: { error: "invalid_plan" },
    });
    // the same read with a text passes: the refusal is the empty text's alone
    const texted = { ...read, objects: [{ ...read.objects[0], text_sha256: HASH }] };
    expect(judgeSlackMessage(plan(HASH), texted).result).toBe("pass");
  });

  it("the text is only ever its SHA-256: 64 lower-case hex characters", () => {
    for (const bad of [
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(64),
      "g".repeat(64),
      "hello world",
      "",
      5,
    ])
      expect(refused({ ...ok, text_sha256: bad }), String(bad)).toBe(
        "invalid_text_hash $.text_sha256",
      );
  });

  it("the summary is what the approver reads: 1 to 200 characters, no control character", () => {
    expect(prepare({ ...ok, summary: "é".repeat(200) })).toBeDefined();
    for (const bad of ["", "   ", "x".repeat(201), "line\nbreak", "nul\u0000", 5])
      expect(refused({ ...ok, summary: bad }), JSON.stringify(bad)).toBe(
        "invalid_summary $.summary",
      );
  });

  it("every code it can raise is in the published closed list", () => {
    expect([...SLACK_POST_MESSAGE_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_channel",
        "invalid_summary",
        "invalid_text_hash",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

describe("slack.post_message estimate (spec §2a)", () => {
  const known = (amount_micros: string) =>
    ({ state: "known", amount_micros, currency: "USD", basis: "customer_estimate" }) as const;
  it("is the agent's declared cost of the call and must be 0", () => {
    expect(adapter.estimate(prepare(ok), known("0"))).toEqual(known("0"));
    for (const [declared, code] of [
      [known("5"), "invalid_estimate"],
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
    action_type: "slack.post_message",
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

describe("slack.post_message verification plan and registry", () => {
  it("the plan names the channel and the hash to look for: no text, no summary", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: { provider: "slack", channel: "C0123456789", text_sha256: HASH },
      },
    ]);
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
  });

  it("a stored snapshot with the hash of the empty text has no plan (F16-15)", () => {
    const stored = snap();
    const text_sha256 = createHash("sha256").update("").digest("hex");
    const empty = { ...stored, payload: { ...stored.payload, text_sha256 } };
    expect(adapter.verification_plan(empty)).toEqual([]);
  });

  it("registers as a delegated-only adapter that can observe and verify", () => {
    const reg = createRegistry([stripeRefundAdapter, adapter]);
    expect(reg.resolve("slack.post_message", "delegated")).toBe(adapter);
    expect(reg.resolve("slack.post_message", "managed")).toEqual({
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

const T0 = "2026-12-05T10:00:00.000Z";
const MSG: FakeSlackMessage = {
  ts: "1796464830.000100",
  channel: "C0123456789",
  text_sha256: HASH,
  posted_at: "2026-12-05T10:00:30.000Z",
};
const ID = `C0123456789:${MSG.ts}`;

describe("what a read proves (spec §4a)", () => {
  const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
  const read = async (f: ReturnType<typeof fakeSlack>, reported: string | null = ID, issued = T0) =>
    judgeSlackMessage(
      plan(),
      await f.port({ token_issued_at: issued, reported_object_id: reported })({
        provider: "slack",
        operation: "channel_history",
        params: plan() as never,
        action_id: "a1",
      }),
    );

  it("a time that is not a string is unknown, and never stored as one (#1053)", async () => {
    // what Date.parse would coerce into a time after the token
    for (const bad of [[MSG.posted_at], 2027, Date.parse("2027-01-01T00:00:00Z")]) {
      const named = await read(fakeSlack([{ ...MSG, posted_at: bad as never }]));
      expect(named.evidence).toMatchObject({
        verdict: "unknown",
        error: "malformed",
        posted_at: null,
      });
      expect((await read(fakeSlack([{ ...MSG, posted_at: bad as never }]), null)).result).toBe(
        "unknown",
      );
      const token = await read(fakeSlack([MSG]), ID, bad as never);
      expect(token.evidence).toMatchObject({ verdict: "unknown", error: "invalid_plan" });
    }
  });

  it("an unreadable time is unknown, never a pass (hard rule 6, #1038)", async () => {
    for (const bad of ["not-a-time", "", "2026-13-45T99:99:99Z"]) {
      // the token's time: nothing can be said about when the message was posted
      const token = await read(fakeSlack([MSG]), ID, bad);
      expect(token.result).toBe("unknown");
      expect(token.evidence).toMatchObject({ verdict: "unknown", error: "invalid_plan" });
      // the message's own time, the one the agent named and the one a search would find
      const named = await read(fakeSlack([{ ...MSG, posted_at: bad }]));
      expect(named.result).toBe("unknown");
      expect(named.evidence).toMatchObject({ verdict: "unknown", error: "malformed" });
      const found = await read(fakeSlack([{ ...MSG, posted_at: bad }]), null);
      expect(found.result).toBe("unknown");
    }
  });

  it("passes for the message the agent named: this channel, this text hash, after the token", async () => {
    const f = fakeSlack([MSG]);
    const r = await read(f);
    expect(r.result).toBe("pass");
    expect(r.evidence).toMatchObject({
      provider: "slack",
      verdict: "pass",
      object_id: ID,
      posted_at: MSG.posted_at,
      matched_by: "reported",
      failed: null,
      error: null,
    });
    expect(f.calls).toEqual([{ method: "GET", host: "slack.com", channel: "C0123456789" }]);
  });

  it("the evidence holds ids and times only: never the text, its hash or the summary", async () => {
    const text = JSON.stringify((await read(fakeSlack([MSG]))).evidence);
    for (const leak of [HASH, "Weekly report", "text"]) expect(text, leak).not.toContain(leak);
  });

  it("never VERIFIED: a message made before the token, or with another text", async () => {
    const old = await read(fakeSlack([{ ...MSG, posted_at: "2026-12-05T09:59:59.000Z" }]));
    expect(old.result).toBe("fail");
    expect(old.evidence).toMatchObject({ verdict: "mismatch", failed: "object_older_than_token" });
    const other = await read(fakeSlack([{ ...MSG, text_sha256: "b".repeat(64) }]));
    expect(other.result).toBe("fail");
    expect(other.evidence).toMatchObject({ verdict: "mismatch", failed: "text" });
  });

  // Slack's ts has microseconds, so the comparison is exact. A message just before the token, in
  // the token's own second, may be clock skew: unknown, never a pass (Codex round 2, #771).
  it("exact: after the token passes; before it in its own second is unknown; an earlier second fails", async () => {
    const at = (posted_at: string, reported: string | null = ID) =>
      read(fakeSlack([{ ...MSG, posted_at }]), reported, "2026-12-05T10:00:00.500Z");
    expect((await at("2026-12-05T10:00:00.600Z")).result).toBe("pass");
    const skew = await at("2026-12-05T10:00:00.400Z");
    expect(skew.result).toBe("unknown");
    expect(skew.evidence).toMatchObject({ verdict: "unknown", error: "same_second_as_token" });
    const search = await at("2026-12-05T10:00:00.400Z", null);
    expect(search.result).toBe("unknown");
    expect(search.evidence).toMatchObject({ error: "same_second_as_token" });
    expect((await at("2026-12-05T09:59:59.900Z")).result).toBe("fail");
  });

  it("a message of another channel is caught even if the port lists it", async () => {
    const f = fakeSlack([MSG]);
    const got = await f.port({ token_issued_at: T0, reported_object_id: ID })({
      provider: "slack",
      operation: "channel_history",
      params: plan() as never,
      action_id: "a1",
    });
    const lying =
      got.result === "ok"
        ? { ...got, objects: got.objects.map((o) => ({ ...o, channel: "C9999999999" })) }
        : got;
    const w = judgeSlackMessage(plan(), lying);
    expect(w.result).toBe("fail");
    expect(w.evidence).toMatchObject({ failed: "wrong_parent" });
  });

  it("a reported id that is not in the channel's history says why", async () => {
    const r = await read(fakeSlack([MSG]), "C0123456789:1796464999.000900");
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "reported_not_in_channel" });
  });

  it("with no reported id: one matching message after the token passes; none or two do not", async () => {
    const found = await read(fakeSlack([MSG]), null);
    expect(found.result).toBe("pass");
    expect(found.evidence).toMatchObject({ matched_by: "search", object_id: ID });
    const none = await read(fakeSlack([{ ...MSG, posted_at: "2026-12-05T09:00:00.000Z" }]), null);
    expect(none.result).toBe("unknown");
    const two = await read(
      fakeSlack([MSG, { ...MSG, ts: "1796464831.000200", posted_at: "2026-12-05T10:00:31.000Z" }]),
      null,
    );
    expect(two.result).toBe("unknown");
    expect(two.evidence).toMatchObject({ error: "ambiguous" });
  });

  it("no answer is unknown, never a fail: no credential, provider down, a cut history", async () => {
    for (const [mode, error] of [
      ["no_credential", "no_credential"],
      ["unavailable", "provider_unavailable"],
      ["truncated", "list_truncated"],
    ] as const) {
      const f = fakeSlack([MSG]);
      f.state.mode = mode;
      const r = await read(f);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error });
    }
  });

  it("a plan that is not Slack's concludes nothing", () => {
    const r = judgeSlackMessage(
      { provider: "stripe" },
      { result: "unavailable", code: "read_failed" },
    );
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "invalid_plan" });
  });
});

describe("observe_result (leaving UNKNOWN)", () => {
  const ctx = (ports: Record<string, unknown>) => ({
    org_id: "org-a",
    action_id: "a1",
    snapshot: snap(),
    credential_ref: null,
    ports,
  });
  const observe = async (c: Parameters<NonNullable<typeof adapter.observe_result>>[0]) =>
    (await adapter.observe_result?.(c)) ?? never();
  const port = (f: ReturnType<typeof fakeSlack>) => ({
    [CONNECTOR_READ_PORT]: f.port({ token_issued_at: T0, reported_object_id: ID }),
  });

  it("present on a pass, not_seen on a mismatch, inconclusive without a port or an answer", async () => {
    expect(await observe(ctx(port(fakeSlack([MSG]))))).toMatchObject({
      kind: "present",
      external_action_id: ID,
    });
    expect(
      (await observe(ctx(port(fakeSlack([{ ...MSG, text_sha256: "b".repeat(64) }]))))).kind,
    ).toBe("not_seen");
    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
    const down = fakeSlack([MSG]);
    down.state.mode = "unavailable";
    expect(await observe(ctx(port(down)))).toEqual({
      kind: "inconclusive",
      code: "provider_unavailable",
    });
  });
});
