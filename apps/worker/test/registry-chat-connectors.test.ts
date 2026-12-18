// The worker's default registry holds `discord.post_message` and `teams.post_message`, delegated
// only (ADR-029, ADR-030): Levyrail never posts a message, and an action of these types now reaches
// its verifier read instead of being refused as an unknown type.
import { discordPostMessageAdapter, teamsPostMessageAdapter } from "@levyrail/connectors-verified";
import { describe, expect, it } from "vitest";
import { DEFAULT_REGISTRY } from "../src/index.js";
import { connectorRequest, judgeConnectorRead } from "../src/verify/connector-check.js";

describe("the worker's default registry, chat connectors", () => {
  it("resolves each type to its adapter for a delegated action and refuses a managed one", () => {
    for (const [type, adapter] of [
      ["discord.post_message", discordPostMessageAdapter],
      ["teams.post_message", teamsPostMessageAdapter],
    ] as const) {
      expect(DEFAULT_REGISTRY.resolve(type, "delegated"), type).toBe(adapter);
      expect(DEFAULT_REGISTRY.resolve(type, "managed"), type).toEqual({
        refused: "execution_mode_not_allowed",
      });
    }
  });

  it("a type no adapter has is not resolved", () => {
    expect(DEFAULT_REGISTRY.resolve("discord.delete_message", "delegated")).toEqual({
      refused: "unknown_action_type",
    });
  });
});

describe("the verify dispatch, chat connectors", () => {
  const plans = {
    discord: {
      provider: "discord",
      guild_id: "100000000000000001",
      channel_id: "200000000000000001",
      text_sha256: "a".repeat(64),
    },
    teams: {
      provider: "teams",
      team_id: "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b",
      channel_id: "19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2",
      body_type: "text",
      text_sha256: "a".repeat(64),
      sender_id: "8ea0e38b-efb3-4757-924a-5f94061cf8c2",
    },
  } as const;

  it("asks the port for one channel message of the plan's own provider", () => {
    for (const [provider, params] of Object.entries(plans))
      expect(connectorRequest(params, "act-1"), provider).toEqual({
        provider,
        operation: "channel_message",
        params,
        action_id: "act-1",
      });
  });

  it("hands the answer to the provider's own judge: no credential is unknown with that provider's evidence, never a pass", () => {
    for (const [provider, params] of Object.entries(plans)) {
      const judged = judgeConnectorRead(params, { result: "unavailable", code: "no_credential" });
      expect(judged.result, provider).toBe("unknown");
      expect(judged.evidence, provider).toMatchObject({
        provider,
        verdict: "unknown",
        error: "no_credential",
        object_id: null,
      });
    }
  });
});
