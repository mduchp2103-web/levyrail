// Independent review of #147 at b2ea4b4: the gateway trusts only its own frozen copy of the
// configuration and the pinned prices; requests are plain strings; send never throws after a call.
import { describe, expect, it } from "vitest";
import {
  type GatewayConfig,
  type GenerateRequest,
  HAIKU_5_5_LIMITS,
  HAIKU_5_5_V1,
  ModelGateway,
  type ModelProvider,
  type ProviderResult,
  loadGatewayConfig,
} from "../src/index.js";

const usage = { inputTokens: 1_000, outputTokens: 2_000 };

/** A fake provider recording each generate call. */
function recorder(
  answer: () => Promise<ProviderResult> = () =>
    Promise.resolve({
      kind: "succeeded",
      requestId: "req_1",
      text: "t",
      stopReason: "end_turn",
      usage,
    }),
) {
  const calls: { model: string; maxTokens: number; req: GenerateRequest }[] = [];
  const provider: ModelProvider = {
    countTokens: () => Promise.resolve(10),
    generate: (model, maxTokens, r) => {
      calls.push({ model, maxTokens, req: r });
      return answer();
    },
  };
  return { provider, calls };
}
const config = (): { -readonly [K in keyof GatewayConfig]: GatewayConfig[K] } => ({
  model: "claude-haiku-5-5",
  prices: HAIKU_5_5_V1,
  limits: HAIKU_5_5_LIMITS,
  maxInputTokens: 90_000,
  maxOutputTokens: 4_000,
});

describe("requests are plain strings", () => {
  it("an array or object prompt or system is refused before counting or sending", async () => {
    const { provider, calls } = recorder();
    const g = new ModelGateway(provider, config());
    for (const bad of [
      { system: "s", prompt: ["p"] },
      { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }], prompt: "p" },
    ])
      expect(await g.prepare("claude-haiku-5-5", bad as unknown as GenerateRequest)).toEqual({
        ok: false,
        reason: "request_invalid",
      });
    expect(calls).toHaveLength(0);
  });
});

describe("configuration from the environment", () => {
  it("an empty model id means unset", () => {
    expect(loadGatewayConfig({ LEVYRAIL_MODEL_ID: "" }, HAIKU_5_5_V1, HAIKU_5_5_LIMITS).model).toBe(
      "claude-haiku-5-5",
    );
  });
});
