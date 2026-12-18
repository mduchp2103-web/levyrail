// The mock API's registry holds `discord.post_message` and `teams.post_message` as the real API's
// does (ADR-029, ADR-030): a client tested against the mock sees the same `201` for a valid
// proposal and the same `422 invalid_payload` for a bad one, not `422 unknown_action_type`.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "./mock/server.js";

const HASH = "a".repeat(64);
const PAYLOADS: Record<string, Record<string, unknown>> = {
  "discord.post_message": {
    guild_id: "100000000000000001",
    channel_id: "200000000000000001",
    text_sha256: HASH,
    summary: "Weekly report announced",
  },
  "teams.post_message": {
    team_id: "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b",
    channel_id: "19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2",
    body_type: "text",
    text_sha256: HASH,
    sender_id: "8ea0e38b-efb3-4757-924a-5f94061cf8c2",
    summary: "Weekly report announced",
  },
};

let mock: MockLevyrail;
let url: string;
let n = 0;
beforeAll(async () => {
  mock = new MockLevyrail();
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const propose = async (type: string, payload: unknown, agent = 1) => {
  const res = await fetch(`${url}/v1/actions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${mockKey("agent", agent)}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `"chat-${String((n += 1))}"`,
    },
    body: JSON.stringify({
      type,
      payload,
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

describe("the mock API, chat connectors", () => {
  it("accepts a valid proposal of each type, for each agent", async () => {
    for (const [type, payload] of Object.entries(PAYLOADS))
      for (const agent of [1, 2]) expect((await propose(type, payload, agent)).status).toBe(201);
  });

  it("refuses a bad payload as invalid_payload, and a type with no adapter as unknown_action_type", async () => {
    const bad = await propose("discord.post_message", {
      ...PAYLOADS["discord.post_message"],
      text: "Hi",
    });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe("invalid_payload");
    const unknown = await propose("discord.delete_message", PAYLOADS["discord.post_message"]);
    expect(unknown.status).toBe(422);
    expect(unknown.body.code).toBe("unknown_action_type");
  });
});
