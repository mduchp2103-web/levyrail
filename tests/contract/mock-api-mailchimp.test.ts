// The mock API's registry holds `mailchimp.create_campaign` as the real API's does
// (docs/connectors/mailchimp.md): a client tested against the mock sees the same `201` for a valid
// proposal and the same `422 invalid_payload` for a bad one, not `422 unknown_action_type`.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "./mock/server.js";

const PAYLOAD = { list_id: "a1b2c3d4e5", subject_line: "December newsletter" };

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
      "Idempotency-Key": `"mailchimp-${String((n += 1))}"`,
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

describe("the mock API, Mailchimp", () => {
  it("accepts a valid proposal, for each agent", async () => {
    const ids = new Set<unknown>();
    for (const agent of [1, 2]) {
      const r = await propose("mailchimp.create_campaign", PAYLOAD, agent);
      expect(r.status).toBe(201);
      ids.add(r.body.action_id);
    }
    // Two actions, not a replay of one.
    expect(ids.size).toBe(2);
  });

  it("refuses a bad payload as invalid_payload, and a type with no adapter as unknown_action_type", async () => {
    const bad = await propose("mailchimp.create_campaign", { ...PAYLOAD, list_id: "A1" });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe("invalid_payload");
    const unknown = await propose("mailchimp.send_campaign", PAYLOAD);
    expect(unknown.status).toBe(422);
    expect(unknown.body.code).toBe("unknown_action_type");
  });
});
