// docs/connectors/discord.md §1, §4, §5, §9 and ADR-029: `discord.post_message`. Pure; the read is
// one channel, a permission guard and one message, served by a fake port that records every request.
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
  CONNECTOR_READ_ERRORS,
  CONNECTOR_READ_PORT,
  DISCORD_POST_MESSAGE_ERROR_CODES,
  discordPostMessageAdapter as adapter,
  judgeDiscordMessage,
  snowflakeMs,
  stripeRefundAdapter,
} from "../src/index.js";
import {
  ADD_REACTIONS,
  CREATE_INVITE,
  READ_MESSAGE_HISTORY,
  SEND_MESSAGES,
  VIEW_CHANNEL,
  WRITE_BITS,
  fakeDiscord,
  snowflakeAt,
} from "./support/fake-discord.js";

const never = (): never => {
  throw new Error("expected a value");
};
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const GUILD_A = "100000000000000001";
const CHAN_A = "200000000000000001";
const GUILD_B = "100000000000000002";
const CHAN_B = "200000000000000002";
const TEXT = "CANARY-TEXT Weekly report is out";
const HASH = sha(TEXT);
const ok = {
  guild_id: GUILD_A,
  channel_id: CHAN_A,
  text_sha256: HASH,
  summary: "Weekly report announced",
};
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

describe("discord.post_message prepare", () => {
  it("accepts the payload and names schema, target and host", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.discord_post_message.v1",
      payload: ok,
      target: {
        host: "discord.com",
        url: `https://discord.com/api/v10/channels/${CHAN_A}/messages`,
      },
    });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, content: "hello" })).toBe("unknown_field $.content");
    expect(refused({ ...ok, text: "hello" })).toBe("unknown_field $.text");
    for (const k of ["guild_id", "channel_id", "text_sha256", "summary"])
      expect(refused(omit(ok, k))).toBe(`missing_field $.${k}`);
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
  });

  it("the guild and the channel are snowflakes, not names, links, mentions or numbers", () => {
    expect(prepare({ ...ok, channel_id: "9".repeat(17) })).toBeDefined();
    expect(prepare({ ...ok, channel_id: "9".repeat(20) })).toBeDefined();
    for (const bad of [
      "general",
      "#general",
      "<#200000000000000001>",
      "9".repeat(16),
      "9".repeat(21),
      "20000000000000000x",
      "",
      5,
      null,
    ]) {
      expect(refused({ ...ok, channel_id: bad }), String(bad)).toBe("invalid_channel $.channel_id");
      expect(refused({ ...ok, guild_id: bad }), String(bad)).toBe("invalid_guild $.guild_id");
    }
  });

  it("the text is only ever its SHA-256: 64 lower-case hex characters, and never the empty text's", () => {
    for (const bad of [
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(64),
      "g".repeat(64),
      "hello world",
      "",
      5,
      sha(""),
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
    expect([...DISCORD_POST_MESSAGE_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_channel",
        "invalid_guild",
        "invalid_summary",
        "invalid_text_hash",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

describe("discord.post_message estimate (spec §2)", () => {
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
    action_type: "discord.post_message",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" },
    expires_at: "2026-12-17T00:00:00Z",
  }).snapshot;
};

describe("discord.post_message verification plan and registry", () => {
  it("the plan names the guild, the channel and the hash: no text, no summary", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: {
          provider: "discord",
          guild_id: GUILD_A,
          channel_id: CHAN_A,
          text_sha256: HASH,
        },
      },
    ]);
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
  });

  it("registers as a delegated-only adapter that can observe and verify", () => {
    const reg = createRegistry([stripeRefundAdapter, adapter]);
    expect(reg.resolve("discord.post_message", "delegated")).toBe(adapter);
    expect(reg.resolve("discord.post_message", "managed")).toEqual({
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

describe("the port's list and the snowflake", () => {
  it("knows credential_can_write, a closed code of the port", () => {
    expect(CONNECTOR_READ_ERRORS).toContain("credential_can_write");
  });
  it("reads the time from the id: (id >> 22) + 1420070400000", () => {
    expect(snowflakeMs("175928847299117063")).toBe(1462015105796);
    expect(snowflakeMs(snowflakeAt("2026-12-05T10:00:30.250Z"))).toBe(
      Date.parse("2026-12-05T10:00:30.250Z"),
    );
    for (const bad of ["", "abc", "1".repeat(16), "1".repeat(21), 17592884729911, null])
      expect(snowflakeMs(bad)).toBeNaN();
  });
});

const T0 = "2026-12-05T10:00:00.000Z";
const MID = snowflakeAt("2026-12-05T10:00:30.000Z");
const MSG = { id: MID, channel_id: CHAN_A, content: TEXT };
const CHANNELS = [
  { id: CHAN_A, guild_id: GUILD_A, type: 0 },
  { id: CHAN_B, guild_id: GUILD_B, type: 0 },
];
const ALLOWED_PATH =
  /^\/channels\/[0-9]{17,20}(\/messages\/[0-9]{17,20}|\/permissions\/member\/bot)?$/;

describe("what a read proves (spec §4)", () => {
  const plan = (payload: unknown = ok) =>
    (adapter.verification_plan(snap(payload))[0] ?? never()).params;
  const ask = async (
    f: ReturnType<typeof fakeDiscord>,
    reported: string | null,
    issued: string,
    payload: unknown,
  ) =>
    f.port({ token_issued_at: issued, reported_object_id: reported })({
      provider: "discord",
      operation: "channel_message",
      params: plan(payload) as never,
      action_id: "a1",
    });
  const read = async (
    f: ReturnType<typeof fakeDiscord>,
    reported: string | null = MID,
    issued = T0,
    payload: unknown = ok,
  ) => judgeDiscordMessage(plan(payload), await ask(f, reported, issued, payload));

  it("passes for the message the agent named: this guild, this channel, this hash, after the token", async () => {
    const r = await read(fakeDiscord(CHANNELS, [MSG]));
    expect(r.result).toBe("pass");
    expect(r.evidence).toMatchObject({
      provider: "discord",
      verdict: "pass",
      object_id: `${CHAN_A}/${MID}`,
      posted_at: "2026-12-05T10:00:30.000Z",
      matched_by: "reported",
      failed: null,
      error: null,
    });
  });

  it("reads only, in ADR-029's order: the channel, the guard, the message, all GETs of the allowlist", async () => {
    const f = fakeDiscord(CHANNELS, [MSG]);
    await read(f);
    expect(f.calls.map((c) => c.path)).toEqual([
      `/channels/${CHAN_A}`,
      `/channels/${CHAN_A}/permissions/member/bot`,
      `/channels/${CHAN_A}/messages/${MID}`,
    ]);
    for (const c of f.calls) {
      expect(c.method).toBe("GET");
      expect(c.host).toBe("discord.com");
      expect(c.path).toMatch(ALLOWED_PATH);
    }
  });

  it("the evidence holds ids and a time only: never the text, its hash, the guild or a token", async () => {
    const text = JSON.stringify((await read(fakeDiscord(CHANNELS, [MSG]))).evidence);
    for (const leak of ["CANARY", HASH, GUILD_A, "Bot ", "Weekly"])
      expect(text, leak).not.toContain(leak);
  });

  it("the time is the snowflake's: before the token it fails, in its own second it is unknown", async () => {
    const older = snowflakeAt("2026-12-05T09:59:59.000Z");
    const r1 = await read(fakeDiscord(CHANNELS, [{ ...MSG, id: older }]), older);
    expect(r1.result).toBe("fail");
    expect(r1.evidence).toMatchObject({ verdict: "mismatch", failed: "object_older_than_token" });
    const skewId = snowflakeAt("2026-12-05T10:00:00.400Z");
    const r2 = await read(
      fakeDiscord(CHANNELS, [{ ...MSG, id: skewId }]),
      skewId,
      "2026-12-05T10:00:00.500Z",
    );
    expect(r2.result).toBe("unknown");
    expect(r2.evidence).toMatchObject({ verdict: "unknown", error: "same_second_as_token" });
    const after = snowflakeAt("2026-12-05T10:00:00.600Z");
    const r3 = await read(
      fakeDiscord(CHANNELS, [{ ...MSG, id: after }]),
      after,
      "2026-12-05T10:00:00.500Z",
    );
    expect(r3.result).toBe("pass");
  });

  it("an unreadable token time or id is unknown, never a pass", async () => {
    for (const bad of ["not-a-time", "", "2026-13-45T99:99:99Z"]) {
      const r = await read(fakeDiscord(CHANNELS, [MSG]), MID, bad);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ error: "invalid_plan" });
    }
    const r = await read(fakeDiscord(CHANNELS, [{ ...MSG, id: "12345" }]), "12345");
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "malformed", posted_at: null });
  });

  it("another text and an edited message fail as text; an empty content is unknown, never a mismatch", async () => {
    const other = await read(fakeDiscord(CHANNELS, [{ ...MSG, content: "something else" }]));
    expect(other.result).toBe("fail");
    expect(other.evidence).toMatchObject({ verdict: "mismatch", failed: "text" });
    const edited = await read(fakeDiscord(CHANNELS, [{ ...MSG, edited: true }]));
    expect(edited.result).toBe("fail");
    expect(edited.evidence).toMatchObject({ verdict: "mismatch", failed: "text" });
    // a bot without the Message Content intent gets an empty content: not a different text
    const blind = await read(fakeDiscord(CHANNELS, [{ ...MSG, content: "" }]));
    expect(blind.result).toBe("unknown");
    expect(blind.evidence).toMatchObject({ verdict: "unknown", error: "scope_missing" });
  });

  it("an empty content never passes, whatever the plan holds", () => {
    const wouldMatch = judgeDiscordMessage(
      { provider: "discord", guild_id: GUILD_A, channel_id: CHAN_A, text_sha256: sha("") },
      {
        result: "ok",
        context: { token_issued_at: T0, reported_object_id: MID },
        objects: [
          {
            id: MID,
            channel_id: CHAN_A,
            guild_id: GUILD_A,
            channel_type: 0,
            content_sha256: sha(""),
            edited: false,
          },
        ],
        truncated: false,
      },
    );
    expect(wouldMatch.result).toBe("unknown");
    expect(wouldMatch.evidence).toMatchObject({ error: "scope_missing" });
  });

  it.each(WRITE_BITS.map((b) => [b.toString(), b] as const))(
    "a bot holding permission bit %s is never read with: the message is not requested",
    async (_name, bit) => {
      const f = fakeDiscord(CHANNELS, [MSG], VIEW_CHANNEL | READ_MESSAGE_HISTORY | bit);
      const r = await read(f);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error: "credential_can_write" });
      expect(f.calls.map((c) => c.path)).toEqual([
        `/channels/${CHAN_A}`,
        `/channels/${CHAN_A}/permissions/member/bot`,
      ]);
    },
  );

  it("Add Reactions and Create Invite are not on the write list (a stated limit)", async () => {
    const f = fakeDiscord(
      CHANNELS,
      [MSG],
      VIEW_CHANNEL | READ_MESSAGE_HISTORY | ADD_REACTIONS | CREATE_INVITE,
    );
    expect((await read(f)).result).toBe("pass");
    expect(SEND_MESSAGES & (ADD_REACTIONS | CREATE_INVITE)).toBe(0n);
  });

  it("another guild's channel, an unknown one and one the bot cannot see are one answer, and nothing else is sent", async () => {
    const answers = new Set<string>();
    const cases: Array<[string, string, "ok" | "forbidden"]> = [
      [GUILD_A, CHAN_B, "ok"], // org A names a channel of org B's guild
      [GUILD_A, "299999999999999999", "ok"], // a channel that does not exist
      [GUILD_A, CHAN_A, "forbidden"], // one the bot cannot see
    ];
    for (const [guild, channel, mode] of cases) {
      const f = fakeDiscord(CHANNELS, [MSG, { ...MSG, channel_id: CHAN_B }]);
      f.state.mode = mode;
      const payload = { ...ok, guild_id: guild, channel_id: channel };
      const r = await read(f, MID, T0, payload);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ error: "account_mismatch", object_id: null });
      answers.add(JSON.stringify(r.evidence));
      // no permission request and no message request for a channel that is not the account's
      expect(f.calls.map((c) => c.path)).toEqual([`/channels/${channel}`]);
    }
    expect(answers.size).toBe(1);
  });

  it("a channel of another type (a thread, a voice channel) is invalid_plan", async () => {
    for (const type of [11, 2]) {
      const r = await read(fakeDiscord([{ id: CHAN_A, guild_id: GUILD_A, type }], [MSG]));
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ error: "invalid_plan" });
    }
    expect(
      (await read(fakeDiscord([{ id: CHAN_A, guild_id: GUILD_A, type: 5 }], [MSG]))).result,
    ).toBe("pass");
  });

  it("two tenants: each plan verifies its own guild's message, and a lying port is caught", async () => {
    const f = fakeDiscord(CHANNELS, [MSG, { id: MID, channel_id: CHAN_B, content: TEXT }]);
    const b = await read(f, MID, T0, { ...ok, guild_id: GUILD_B, channel_id: CHAN_B });
    expect(b.result).toBe("pass");
    expect(b.evidence).toMatchObject({ object_id: `${CHAN_B}/${MID}` });
    const obj = (channel_id: string, guild_id: string) => ({
      id: MID,
      channel_id,
      guild_id,
      channel_type: 0,
      content_sha256: HASH,
      edited: false,
    });
    const lie = (o: ReturnType<typeof obj>) =>
      judgeDiscordMessage(plan(), {
        result: "ok",
        context: { token_issued_at: T0, reported_object_id: MID },
        objects: [o],
        truncated: false,
      });
    const crossed = lie(obj(CHAN_B, GUILD_B));
    expect(crossed.result).toBe("fail");
    expect(crossed.evidence).toMatchObject({ failed: "wrong_parent" });
    const wrongGuild = lie(obj(CHAN_A, GUILD_B));
    expect(wrongGuild.result).toBe("unknown");
    expect(wrongGuild.evidence).toMatchObject({ error: "account_mismatch" });
  });

  it("no reported id, or one that is not in the channel, is unknown with its reason", async () => {
    const none = await read(fakeDiscord(CHANNELS, [MSG]), null);
    expect(none.result).toBe("unknown");
    expect(none.evidence).toMatchObject({ error: "reported_missing", object_id: null });
    const gone = await read(fakeDiscord(CHANNELS, [MSG]), snowflakeAt("2026-12-05T10:05:00.000Z"));
    expect(gone.result).toBe("unknown");
    expect(gone.evidence).toMatchObject({ error: "item_not_found" });
  });

  it("no answer is unknown, never a fail: no credential, Discord down", async () => {
    for (const [mode, error] of [
      ["no_credential", "no_credential"],
      ["unavailable", "provider_unavailable"],
    ] as const) {
      const f = fakeDiscord(CHANNELS, [MSG]);
      f.state.mode = mode;
      const r = await read(f);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error });
    }
  });

  it("a plan that is not Discord's concludes nothing", () => {
    const r = judgeDiscordMessage(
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
  const port = (f: ReturnType<typeof fakeDiscord>) => ({
    [CONNECTOR_READ_PORT]: f.port({ token_issued_at: T0, reported_object_id: MID }),
  });

  it("present on a pass, not_seen on a mismatch, inconclusive without a port or an answer", async () => {
    expect(await observe(ctx(port(fakeDiscord(CHANNELS, [MSG]))))).toMatchObject({
      kind: "present",
      external_action_id: `${CHAN_A}/${MID}`,
    });
    expect(
      (await observe(ctx(port(fakeDiscord(CHANNELS, [{ ...MSG, content: "other" }]))))).kind,
    ).toBe("not_seen");
    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
    const down = fakeDiscord(CHANNELS, [MSG]);
    down.state.mode = "unavailable";
    expect(await observe(ctx(port(down)))).toEqual({
      kind: "inconclusive",
      code: "provider_unavailable",
    });
    const writer = fakeDiscord(CHANNELS, [MSG], SEND_MESSAGES);
    expect(await observe(ctx(port(writer)))).toEqual({
      kind: "inconclusive",
      code: "credential_can_write",
    });
  });
});
