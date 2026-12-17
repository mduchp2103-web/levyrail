// C4's condition 2 on #1618: the placeholder the worker builds for a thread or a voice channel
// (the channel's own type, the empty-content hash, `edited: false`, built by Levyrail and not read
// from Discord) can never reach `pass` or a `mismatch` in the judge, whatever hash the plan holds.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type DiscordMessageObject, judgeDiscordMessage } from "../src/index.js";

const EMPTY = createHash("sha256").update("", "utf8").digest("hex");
const GUILD = "111111111111111111";
const CHANNEL = "333333333333333333";
const MESSAGE = "444444444444444444";
const plan = (hash: string) => ({
  provider: "discord",
  guild_id: GUILD,
  channel_id: CHANNEL,
  text_sha256: hash,
});
const placeholder = (channel_type: number): DiscordMessageObject => ({
  id: MESSAGE,
  channel_id: CHANNEL,
  guild_id: GUILD,
  channel_type,
  content_sha256: EMPTY,
  edited: false,
});
const read = (o: DiscordMessageObject) => ({
  result: "ok" as const,
  context: { token_issued_at: "2020-01-01T00:00:00.000Z", reported_object_id: MESSAGE },
  objects: [o],
  truncated: false,
});

describe("the thread and voice placeholder", () => {
  it.each([2, 4, 10, 11, 12, 13, 15])(
    "channel type %i ends unknown / invalid_plan, whatever the plan's hash (even the empty one)",
    (type) => {
      for (const hash of ["a".repeat(64), EMPTY, "0".repeat(64)]) {
        const r = judgeDiscordMessage(plan(hash), read(placeholder(type)));
        expect(r.result).toBe("unknown");
        expect(r.evidence.error).toBe("invalid_plan");
        expect(r.evidence.failed).toBeNull();
      }
    },
  );
  it("text (0) and announcement (5) channels are judged on their content, not set aside", () => {
    for (const type of [0, 5]) {
      const r = judgeDiscordMessage(plan("a".repeat(64)), read(placeholder(type)));
      expect(r.evidence.error).not.toBe("invalid_plan");
    }
  });
});
