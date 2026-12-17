// The Discord read of the connector port (ADR-029 §2.2, docs/connectors/discord.md §4–§5): what is
// sent, to whom, in which order, and that nothing else can be. The HTTP layer is a recording stub.
import { createHash } from "node:crypto";
import type { DiscordReadRequest } from "@levyrail/connectors-verified";
import type { BoundedRead } from "@levyrail/bounded-http";
import { describe, expect, it } from "vitest";
import {
  DISCORD_HOST,
  DISCORD_WRITE_BITS,
  type DiscordReadContext,
  DiscordReadConfigError,
  canWrite,
  discordReader,
  discordReaderFromEnv,
} from "../src/verify/discord-read.js";

const GUILD = "111111111111111111";
const OTHER_GUILD = "222222222222222222";
const CHANNEL = "333333333333333333";
const MESSAGE = "444444444444444444";
const BOT = "555555555555555555";
const TOKEN = "bot-token-secret";
const TEXT = "Release notes are live";
const HASH = createHash("sha256").update(TEXT, "utf8").digest("hex");

interface Call {
  readonly url: string;
  readonly maxRedirects: number | undefined;
  readonly hosts: string[];
  readonly headers: Record<string, string> | undefined;
}

const reply = (status: number, json?: unknown): BoundedRead => {
  const base = { url: null, redirects: [], addressClass: "public" as const, classified: true };
  if (status >= 200 && status < 300)
    return {
      ...base,
      kind: "response",
      finalUrl: "x",
      status,
      body: Buffer.from(JSON.stringify(json ?? {})),
    };
  return { ...base, kind: "error", error: "http_error", finalUrl: "x", status };
};
const raw = (body: string): BoundedRead => ({
  url: null,
  redirects: [],
  addressClass: "public",
  classified: true,
  kind: "response",
  finalUrl: "x",
  status: 200,
  body: Buffer.from(body),
});
const failure = (error: "timeout" | "transport" | "redirect_limit"): BoundedRead => ({
  url: null,
  redirects: [],
  addressClass: "public",
  classified: true,
  kind: "error",
  error,
});

const channelBody = (over: Record<string, unknown> = {}) => ({
  id: CHANNEL,
  guild_id: GUILD,
  type: 0,
  ...over,
});
const message = (over: Record<string, unknown> = {}) => ({
  id: MESSAGE,
  channel_id: CHANNEL,
  content: TEXT,
  edited_timestamp: null,
  ...over,
});

type Answers = {
  channel?: () => BoundedRead;
  guard?: () => BoundedRead;
  message?: () => BoundedRead;
};

function setup(answers: Answers = {}, extra: Partial<Parameters<typeof discordReader>[0]> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const reader = discordReader({
    botToken: TOKEN,
    botUserId: BOT,
    read: { devPrivateHosts: new Set() },
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    get: (url, o) => {
      calls.push({
        url,
        maxRedirects: o.maxRedirects,
        hosts: [...o.allowedHosts],
        headers: o.headers === undefined ? undefined : { ...o.headers },
      });
      if (url.endsWith(`/permissions/member/${BOT}`))
        return Promise.resolve(answers.guard?.() ?? reply(200, { permissions: "1024" }));
      if (url.includes("/messages/"))
        return Promise.resolve(answers.message?.() ?? reply(200, message()));
      return Promise.resolve(answers.channel?.() ?? reply(200, channelBody()));
    },
    ...extra,
  });
  return {
    reader,
    calls,
    sleeps,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const req = (over: Partial<DiscordReadRequest["params"]> = {}): DiscordReadRequest => ({
  provider: "discord",
  operation: "channel_message",
  action_id: "act-1",
  params: {
    provider: "discord",
    guild_id: GUILD,
    channel_id: CHANNEL,
    text_sha256: HASH,
    ...over,
  },
});
const ctx = (over: Partial<DiscordReadContext> = {}): DiscordReadContext => ({
  orgId: "org-1",
  account: { guildId: GUILD },
  tokenIssuedAt: "2026-12-17T10:00:00.000Z",
  reported: MESSAGE,
  ...over,
});
const gone = (code: string) => ({ result: "unavailable", code });

describe("discord read: three GETs in order and no others", () => {
  it("channel, then the guard, then the message, on the one host, with the shared bot token", async () => {
    const t = setup();
    const r = await t.reader.read(req(), ctx());
    expect(t.calls.map((c) => c.url)).toEqual([
      `https://${DISCORD_HOST}/api/v10/channels/${CHANNEL}`,
      `https://${DISCORD_HOST}/api/v10/channels/${CHANNEL}/permissions/member/${BOT}`,
      `https://${DISCORD_HOST}/api/v10/channels/${CHANNEL}/messages/${MESSAGE}`,
    ]);
    for (const c of t.calls) {
      expect(c.hosts).toEqual([DISCORD_HOST]);
      // The credential goes to one URL only: no redirect is followed.
      expect(c.maxRedirects).toBe(0);
      expect(c.headers).toEqual({ authorization: `Bot ${TOKEN}` });
    }
    expect(r).toEqual({
      result: "ok",
      context: { token_issued_at: "2026-12-17T10:00:00.000Z", reported_object_id: MESSAGE },
      objects: [
        {
          id: MESSAGE,
          channel_id: CHANNEL,
          guild_id: GUILD,
          channel_type: 0,
          content_sha256: HASH,
          edited: false,
        },
      ],
      truncated: false,
    });
  });

  it("returns no text and no token, and marks an edited message", async () => {
    const t = setup({
      message: () => reply(200, message({ edited_timestamp: "2026-12-17T10:01:00.000000+00:00" })),
    });
    const r = await t.reader.read(req(), ctx());
    expect(JSON.stringify(r)).not.toContain(TEXT);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(r.result === "ok" && r.objects[0]?.edited).toBe(true);
  });

  it("every request over every path is a GET of one of the three forms on discord.com", async () => {
    const t = setup();
    await t.reader.read(req(), ctx());
    await t.reader.read(req(), ctx({ reported: null }));
    await t.reader.read(req({ channel_id: "999999999999999999" }), ctx());
    const forms = [
      new RegExp(`^https://discord\\.com/api/v10/channels/[0-9]+$`),
      new RegExp(`^https://discord\\.com/api/v10/channels/[0-9]+/permissions/member/${BOT}$`),
      new RegExp(`^https://discord\\.com/api/v10/channels/[0-9]+/messages/[0-9]+$`),
    ];
    expect(t.calls.length).toBe(6);
    for (const c of t.calls) {
      expect(forms.some((f) => f.test(c.url))).toBe(true);
      expect(c.url).not.toMatch(/[?#]/);
    }
  });

  it("refuses an id that is not a snowflake with no request", async () => {
    const t = setup();
    for (const bad of [
      req({ guild_id: `${GUILD}/../x` }),
      req({ channel_id: `${CHANNEL}/permissions` }),
      req({ channel_id: "general" }),
    ])
      expect(await t.reader.read(bad, ctx({ account: { guildId: bad.params.guild_id } }))).toEqual(
        gone("read_failed"),
      );
    // a reported id that is not a snowflake reads nothing: the judge ends item_not_found
    const r = await t.reader.read(req(), ctx({ reported: "1/../../me" }));
    expect(r.result === "ok" && r.objects).toEqual([]);
    expect(t.calls).toHaveLength(0);
  });

  it("makes no request without a reported id", async () => {
    const t = setup();
    const r = await t.reader.read(req(), ctx({ reported: null }));
    expect(r.result === "ok" && r.objects).toEqual([]);
    expect(t.calls).toHaveLength(0);
  });
});

describe("discord read: whose guild it is (hard rule 2)", () => {
  it("a payload guild that is not the account's ends account_mismatch before any request", async () => {
    const t = setup();
    expect(await t.reader.read(req({ guild_id: OTHER_GUILD }), ctx())).toEqual(
      gone("account_mismatch"),
    );
    expect(t.calls).toHaveLength(0);
  });
  it("no live account, or no verifier bot configured, ends no_credential with no request", async () => {
    const t = setup();
    expect(await t.reader.read(req(), ctx({ account: null }))).toEqual(gone("no_credential"));
    const u = setup({}, { botToken: null, botUserId: null });
    expect(await u.reader.read(req(), ctx())).toEqual(gone("no_credential"));
    expect(t.calls.length + u.calls.length).toBe(0);
  });
  it("a channel of another guild, a missing one and one the bot cannot see all end account_mismatch, and nothing more is sent", async () => {
    const answers: Array<() => BoundedRead> = [
      () => reply(200, channelBody({ guild_id: OTHER_GUILD })),
      () => reply(404),
      () => reply(403),
    ];
    for (const channel of answers) {
      const t = setup({ channel });
      expect(await t.reader.read(req(), ctx())).toEqual(gone("account_mismatch"));
      expect(t.calls).toHaveLength(1);
    }
  });
  it("two guilds, two orgs: each read uses its own account's guild and refuses the other's", async () => {
    // the fake answers as the guild of the channel's own id: 3...3 is guild 1, 6...6 is guild 2
    const other = "666666666666666666";
    const t = setup(
      {},
      {
        get: (url) =>
          Promise.resolve(
            url.endsWith(`/channels/${other}`)
              ? reply(200, channelBody({ id: other, guild_id: OTHER_GUILD }))
              : url.endsWith(`/channels/${CHANNEL}`)
                ? reply(200, channelBody())
                : url.includes("/permissions/")
                  ? reply(200, { permissions: "1024" })
                  : reply(200, message({ channel_id: url.includes(other) ? other : CHANNEL })),
          ),
      },
    );
    const two = ctx({ orgId: "org-2", account: { guildId: OTHER_GUILD } });
    expect((await t.reader.read(req(), ctx())).result).toBe("ok");
    expect(
      (await t.reader.read(req({ guild_id: OTHER_GUILD, channel_id: other }), two)).result,
    ).toBe("ok");
    // org 2 naming org 1's guild, or org 1 naming org 2's channel, is refused
    expect(await t.reader.read(req(), two)).toEqual(gone("account_mismatch"));
    expect(await t.reader.read(req({ channel_id: other }), ctx())).toEqual(
      gone("account_mismatch"),
    );
  });
});

describe("discord read: the channel (step 1)", () => {
  it("a thread or a voice channel is not read: the judge gets a placeholder that ends invalid_plan, and no guard or message GET is made", async () => {
    for (const type of [2, 11, 12]) {
      const t = setup({ channel: () => reply(200, channelBody({ type })) });
      const r = await t.reader.read(req(), ctx());
      expect(r.result === "ok" && r.objects[0]?.channel_type).toBe(type);
      expect(t.calls).toHaveLength(1);
    }
  });
  it("an announcement channel (type 5) is read", async () => {
    const t = setup({ channel: () => reply(200, channelBody({ type: 5 })) });
    expect((await t.reader.read(req(), ctx())).result).toBe("ok");
    expect(t.calls).toHaveLength(3);
  });
  it("401 is no_credential, 5xx and timeouts are provider_unavailable, a bad body is read_failed", async () => {
    const run = async (channel: () => BoundedRead) => setup({ channel }).reader.read(req(), ctx());
    expect(await run(() => reply(401))).toEqual(gone("no_credential"));
    expect(await run(() => reply(503))).toEqual(gone("provider_unavailable"));
    expect(await run(() => failure("timeout"))).toEqual(gone("provider_unavailable"));
    expect(await run(() => failure("transport"))).toEqual(gone("provider_unavailable"));
    expect(await run(() => failure("redirect_limit"))).toEqual(gone("read_failed"));
    expect(await run(() => raw("<html>"))).toEqual(gone("read_failed"));
    expect(await run(() => reply(200, { type: 0 }))).toEqual(gone("read_failed"));
    expect(await run(() => reply(418))).toEqual(gone("read_failed"));
  });
});

describe("discord read: the guard (step 2, ADR-029 §2.2)", () => {
  const withBits = (bits: bigint) =>
    setup({ guard: () => reply(200, { permissions: bits.toString() }) });

  it("the write list has eighteen bits, each distinct", () => {
    expect(DISCORD_WRITE_BITS).toHaveLength(18);
    expect(new Set(DISCORD_WRITE_BITS).size).toBe(18);
  });
  it.each([3, 4, 11, 13, 28, 29, 34, 35, 36, 38, 51, 1, 2, 5, 27, 30, 33, 40])(
    "bit %i alone ends credential_can_write and no message is read",
    async (bit) => {
      const t = withBits(1n << BigInt(bit));
      expect(await t.reader.read(req(), ctx())).toEqual(gone("credential_can_write"));
      expect(t.calls).toHaveLength(2);
    },
  );
  it("a write bit among harmless ones, or the top bit set, still ends credential_can_write", async () => {
    const t = withBits((1n << 10n) | (1n << 16n) | (1n << 11n));
    expect(await t.reader.read(req(), ctx())).toEqual(gone("credential_can_write"));
    const u = withBits((1n << 63n) | (1n << 13n));
    expect(await u.reader.read(req(), ctx())).toEqual(gone("credential_can_write"));
  });
  it.each([0, 6, 10, 16])("bit %i (not on the list) lets the read go on", async (bit) => {
    const t = withBits(1n << BigInt(bit));
    expect((await t.reader.read(req(), ctx())).result).toBe("ok");
    expect(t.calls).toHaveLength(3);
  });
  it("canWrite is false for nothing and for read bits only", () => {
    expect(canWrite(0n)).toBe(false);
    expect(canWrite((1n << 10n) | (1n << 16n))).toBe(false);
  });
  it("a permissions value that is not a decimal string of at most 64 bits is no read", async () => {
    for (const permissions of [1024, "0x400", "-1", "", "18446744073709551616", null]) {
      const t = setup({ guard: () => reply(200, { permissions }) });
      expect(await t.reader.read(req(), ctx())).toEqual(gone("read_failed"));
      expect(t.calls).toHaveLength(2);
    }
    expect(await setup({ guard: () => raw("nope") }).reader.read(req(), ctx())).toEqual(
      gone("read_failed"),
    );
  });
  it("403 and 404 are scope_missing, 401 is no_credential, 5xx is provider_unavailable", async () => {
    const run = (guard: () => BoundedRead) => setup({ guard }).reader.read(req(), ctx());
    expect(await run(() => reply(403))).toEqual(gone("scope_missing"));
    expect(await run(() => reply(404))).toEqual(gone("scope_missing"));
    expect(await run(() => reply(401))).toEqual(gone("no_credential"));
    expect(await run(() => reply(500))).toEqual(gone("provider_unavailable"));
    expect(await run(() => reply(418))).toEqual(gone("read_failed"));
  });
});

describe("discord read: the message (step 3)", () => {
  const run = (message: () => BoundedRead) => setup({ message }).reader.read(req(), ctx());
  it("404 is never a failure: no object, the judge ends item_not_found", async () => {
    const r = await run(() => reply(404));
    expect(r.result === "ok" && r.objects).toEqual([]);
  });
  it("403 is scope_missing, 5xx provider_unavailable, a bad body read_failed", async () => {
    expect(await run(() => reply(403))).toEqual(gone("scope_missing"));
    expect(await run(() => reply(502))).toEqual(gone("provider_unavailable"));
    expect(await run(() => raw("<html>"))).toEqual(gone("read_failed"));
    expect(await run(() => reply(200, { id: MESSAGE }))).toEqual(gone("read_failed"));
    expect(await run(() => reply(200, message({ id: "not-a-snowflake" })))).toEqual(
      gone("read_failed"),
    );
  });
  it("an empty content is hashed as the empty string, which the judge reads as scope_missing", async () => {
    const r = await run(() => reply(200, message({ content: "" })));
    expect(r.result === "ok" && r.objects[0]?.content_sha256).toBe(
      createHash("sha256").update("").digest("hex"),
    );
  });
  it("the message's own channel id is carried, so another channel's message is wrong_parent in the judge", async () => {
    const r = await run(() => reply(200, message({ channel_id: "999999999999999999" })));
    expect(r.result === "ok" && r.objects[0]?.channel_id).toBe("999999999999999999");
  });
});

describe("discord read: limits", () => {
  it("a 429 is retried read-only with backoff, then provider_unavailable; no more than 3 tries of one GET", async () => {
    const t = setup({ channel: () => reply(429) });
    expect(await t.reader.read(req(), ctx())).toEqual(gone("provider_unavailable"));
    expect(t.calls).toHaveLength(3);
    expect(t.sleeps).toEqual([500, 1000]);
  });
  it("a 429 followed by an answer reads on", async () => {
    let n = 0;
    const t = setup({ channel: () => (n++ === 0 ? reply(429) : reply(200, channelBody())) });
    expect((await t.reader.read(req(), ctx())).result).toBe("ok");
  });
  it("a per-org budget stops one org without touching another", async () => {
    const t = setup({}, { perOrgPerMinute: 2 });
    await t.reader.read(req(), ctx());
    await t.reader.read(req(), ctx());
    const before = t.calls.length;
    expect(await t.reader.read(req(), ctx())).toEqual(gone("provider_unavailable"));
    expect(t.calls).toHaveLength(before);
    expect((await t.reader.read(req(), ctx({ orgId: "org-2" }))).result).toBe("ok");
    t.advance(61_000);
    expect((await t.reader.read(req(), ctx())).result).toBe("ok");
  });
  it("after repeated 403 the guild is not read for a while, then again", async () => {
    const t = setup({ message: () => reply(403) });
    for (let i = 0; i < 3; i++) await t.reader.read(req(), ctx());
    const before = t.calls.length;
    expect(await t.reader.read(req(), ctx())).toEqual(gone("scope_missing"));
    expect(t.calls).toHaveLength(before);
    t.advance(5 * 60_000 + 1);
    await t.reader.read(req(), ctx());
    expect(t.calls.length).toBeGreaterThan(before);
  });
});

describe("discord read: the refusal count (C4's nit on #1618)", () => {
  it("a 404 on the channel does not reset the count of refusals; only a good message read does", async () => {
    let step = 0;
    // message 403 twice, then a channel 404, then a message 403 again: the third refusal stops the guild
    const t = setup({
      channel: () => (step === 2 ? reply(404) : reply(200, channelBody())),
      message: () => reply(403),
    });
    await t.reader.read(req(), ctx());
    step++;
    await t.reader.read(req(), ctx());
    step++;
    await t.reader.read(req(), ctx()); // channel 404
    step++;
    await t.reader.read(req(), ctx()); // third message 403
    const before = t.calls.length;
    expect(await t.reader.read(req(), ctx())).toEqual(gone("scope_missing"));
    expect(t.calls).toHaveLength(before);
  });
});

describe("discordReaderFromEnv", () => {
  const read = { devPrivateHosts: new Set<string>() };
  const good = {
    LEVYRAIL_DISCORD_BOT_TOKEN: "x".repeat(30),
    LEVYRAIL_DISCORD_BOT_USER_ID: BOT,
  };
  it("is off with neither variable, or both blank", () => {
    expect(discordReaderFromEnv({}, read)).toBeNull();
    expect(
      discordReaderFromEnv(
        { LEVYRAIL_DISCORD_BOT_TOKEN: " ", LEVYRAIL_DISCORD_BOT_USER_ID: "" },
        read,
      ),
    ).toBeNull();
  });
  it("is a reader with both set", () => {
    expect(discordReaderFromEnv(good, read)).not.toBeNull();
  });
  it("stops the start-up on one without the other, a token that is not header-safe, or a bad bot id, and says no value", () => {
    const bad = [
      { LEVYRAIL_DISCORD_BOT_TOKEN: good.LEVYRAIL_DISCORD_BOT_TOKEN },
      { LEVYRAIL_DISCORD_BOT_USER_ID: BOT },
      { ...good, LEVYRAIL_DISCORD_BOT_TOKEN: `${"x".repeat(25)} y` },
      { ...good, LEVYRAIL_DISCORD_BOT_TOKEN: `${"x".repeat(25)}\r\nX-Evil: 1` },
      { ...good, LEVYRAIL_DISCORD_BOT_TOKEN: "short" },
      { ...good, LEVYRAIL_DISCORD_BOT_USER_ID: "12ab" },
    ];
    for (const env of bad) {
      let message = "";
      try {
        discordReaderFromEnv(env, read);
      } catch (e) {
        expect(e).toBeInstanceOf(DiscordReadConfigError);
        message = (e as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("x".repeat(20));
    }
  });
});
