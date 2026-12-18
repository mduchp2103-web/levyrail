// Discord and Teams in the Connector node: the payload carries the hash of the text, never the text;
// Teams carries the body type and the sender, and refuses a body type the adapter would refuse.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { discordPostMessageAdapter, teamsPostMessageAdapter } from "@levyrail/connectors-verified";
import { CONNECTORS } from "../src/index.js";
import { CONNECTOR_FIELDS } from "../src/nodes/LevyrailConnector/types.js";

const TEXT = "Order 4411 shipped, with a secret-looking word: hunter2";
const DISCORD = {
  guildId: "123456789012345678",
  channelId: "234567890123456789",
  text: TEXT,
  summary: "Shipping notice",
};
const TEAMS = {
  teamId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
  channelId: "19:abc123_def-456@thread.tacv2",
  bodyType: "text",
  text: TEXT,
  senderId: "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d",
  summary: "Shipping notice",
};
const HASH = createHash("sha256").update(TEXT, "utf8").digest("hex");
const build = (type: string, params: Record<string, unknown>) => {
  const c = CONNECTORS.find((x) => x.value === type);
  if (c === undefined) throw new Error(`no connector ${type}`);
  return c.build((n) => params[n] ?? "");
};

describe("Discord and Teams in the Connector node", () => {
  it("send the hash of the text and never the text", () => {
    for (const [type, params] of [
      ["discord.post_message", DISCORD],
      ["teams.post_message", TEAMS],
    ] as const) {
      const payload = build(type, params);
      expect(payload).toMatchObject({ text_sha256: HASH });
      expect(JSON.stringify(payload)).not.toContain("hunter2");
      expect(payload).not.toHaveProperty("text");
    }
  });

  it("Discord names the guild and the channel by ID, and the adapter accepts the payload", () => {
    const p = build("discord.post_message", DISCORD);
    expect(p).toMatchObject({ guild_id: DISCORD.guildId, channel_id: DISCORD.channelId });
    expect(() => discordPostMessageAdapter.prepare(p as never)).not.toThrow();
    // An ID that arrives as a number (an expression on unquoted JSON) is refused, never converted:
    // a real snowflake is larger than 2^53.
    expect(() => build("discord.post_message", { ...DISCORD, guildId: 1234567890123456 })).toThrow(
      /guildId must be text/,
    );
    expect(() =>
      build("discord.post_message", { ...DISCORD, channelId: 2345678901234567 }),
    ).toThrow(/channelId must be text/);
  });

  it("Teams carries the body type and the sender, and refuses another body type when the payload is built", () => {
    for (const bodyType of ["text", "html"]) {
      const p = build("teams.post_message", { ...TEAMS, bodyType });
      expect(p).toMatchObject({ body_type: bodyType, sender_id: TEAMS.senderId });
      expect(() => teamsPostMessageAdapter.prepare(p as never)).not.toThrow();
    }
    expect(() => build("teams.post_message", { ...TEAMS, bodyType: "markdown" })).toThrow(
      /bodyType must be text or html/,
    );
    expect(() => build("teams.post_message", { ...TEAMS, senderId: "" })).toThrow(/senderId/);
  });

  it("a field that names a team, a guild or a channel is a typed field of its type only", () => {
    const shows = (name: string) =>
      CONNECTOR_FIELDS.filter((f) => f.name === name).flatMap(
        (f) => (f.displayOptions?.show?.connectorType as string[] | undefined) ?? [],
      );
    expect(shows("guildId")).toEqual(["discord.post_message"]);
    expect(shows("teamId")).toEqual(["teams.post_message"]);
    expect(shows("channelId").sort()).toEqual(["discord.post_message", "teams.post_message"]);
  });
});
