// `discord.post_message` and `teams.post_message` are in the API's registry (ADR-029, ADR-030): a
// proposal is no longer refused as an unknown action type, plans the one `connector_read`, and is
// delegated. Their payload is checked by their adapters, so a bad one is `422 invalid_payload`.
// PGlite, all migrations. Tenants A and B, two sites each, one budget each (USD).
import { actions, budgets } from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
  for (const o of [t.A, t.B])
    await t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 10_000_000n });
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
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
const TYPES = Object.keys(PAYLOADS);
const propose = async (o: Org, type: string, idem: string, over: Record<string, unknown> = {}) =>
  call(
    t.app,
    "POST",
    "/v1/actions",
    await t.agentKey(o),
    {
      type,
      payload: { ...PAYLOADS[type], ...over },
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    },
    idem,
  );
const rows = (o: Org) => t.db.select().from(actions).where(eq(actions.orgId, o.org));

describe("proposing a Discord or Teams message", () => {
  it("is accepted, delegated, and plans the one connector_read, per org", async () => {
    for (const type of TYPES) {
      const r = await propose(t.A, type, `a-${type}`);
      expect(r.status, type).toBe(201);
      const [a] = await t.db
        .select()
        .from(actions)
        .where(eq(actions.id, (await json(r)).action_id as string));
      expect(a?.type).toBe(type);
      expect(a?.executionMode).toBe("delegated");
      expect(a?.plannedChecks).toEqual(["connector_read"]);
      expect(a?.orgId).toBe(t.A.org);
    }
    expect(await rows(t.A)).toHaveLength(2);
    expect(await rows(t.B)).toEqual([]);
    for (const type of TYPES)
      expect((await propose(t.B, type, `b-${type}`)).status, type).toBe(201);
    expect(await rows(t.B)).toHaveLength(2);
    expect(await rows(t.A)).toHaveLength(2);
  });

  it("a bad payload is 422 invalid_payload and stores nothing; the text is never accepted", async () => {
    for (const [type, over] of [
      ["discord.post_message", { guild_id: "general" }],
      ["discord.post_message", { text: "Hello" }],
      ["teams.post_message", { team_id: "not-a-guid" }],
      ["teams.post_message", { text: "Hello" }],
    ] as const) {
      const r = await propose(t.A, type, `bad-${type}-${Object.keys(over).join()}`, over);
      expect(r.status, type).toBe(422);
      expect((await json(r)).code).toBe("invalid_payload");
    }
    expect(await rows(t.A)).toEqual([]);
  });

  it("a type that no adapter has is still refused as unknown", async () => {
    const r = await call(
      t.app,
      "POST",
      "/v1/actions",
      await t.agentKey(t.A),
      {
        type: "discord.delete_message",
        payload: PAYLOADS["discord.post_message"],
        estimate: { amount_micros: "0", currency: "USD" },
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      "unknown-1",
    );
    expect(r.status).toBe(422);
    expect((await json(r)).code).toBe("unknown_action_type");
  });
});
