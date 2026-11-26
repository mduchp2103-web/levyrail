// Independent review of #147 at b2ea4b4: the gateway trusts only its own frozen copy of the
// configuration and the pinned prices; requests are plain strings; send never throws after a call.
import { rational } from "@levyrail/money";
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

const req: GenerateRequest = { system: "s", prompt: "p" };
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

describe("the configuration is read once and the prices are the pinned ones", () => {
  it("changing the caller's config after construction changes nothing", async () => {
    const { provider, calls } = recorder();
    const cfg = config();
    const g = new ModelGateway(provider, cfg);
    cfg.maxOutputTokens = 64_000;
    cfg.maxInputTokens = Number.MAX_SAFE_INTEGER;
    const p = await g.prepare("claude-haiku-5-5", req);
    if (!p.ok) throw new Error("not prepared");
    expect(p.maxTokens).toBe(4_000);
    cfg.model = "claude-opus-5-5";
    await g.send(p, req);
    expect(calls).toEqual([{ model: "claude-haiku-5-5", maxTokens: 4_000, req }]);
  });

  it("forged price tiers with the pinned id never price the metering", async () => {
    const { provider } = recorder();
    const forged = {
      ...HAIKU_5_5_V1,
      tiers: [{ maxPromptTokens: null, inputMicrosPerMTok: 0n, outputMicrosPerMTok: 0n }],
    };
    const g = new ModelGateway(provider, { ...config(), prices: forged as typeof HAIKU_5_5_V1 });
    const p = await g.prepare("claude-haiku-5-5", req);
    if (!p.ok) throw new Error("not prepared");
    expect(await g.send(p, req)).toMatchObject({
      kind: "succeeded",
      meteredMicros: rational(1_100n),
    });
  });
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

describe("send never throws after the call went out", () => {
  it("a provider answering a non-object, or throwing, is unknown after exactly one call", async () => {
    for (const answer of [
      () => Promise.resolve(undefined as unknown as ProviderResult),
      () => Promise.resolve(null as unknown as ProviderResult),
      () => Promise.reject(new Error("boom")),
    ]) {
      const { provider, calls } = recorder(answer);
      const g = new ModelGateway(provider, config());
      const p = await g.prepare("claude-haiku-5-5", req);
      if (!p.ok) throw new Error("not prepared");
      expect(await g.send(p, req)).toEqual({
        kind: "unknown",
        requestId: null,
        reason: "provider_error",
      });
      expect(await g.send(p, req)).toMatchObject({ kind: "failed" });
      expect(calls).toHaveLength(1);
    }
  });
});

describe("configuration from the environment", () => {
  it("an empty model id means unset", () => {
    expect(loadGatewayConfig({ LEVYRAIL_MODEL_ID: "" }, HAIKU_5_5_V1, HAIKU_5_5_LIMITS).model).toBe(
      "claude-haiku-5-5",
    );
  });
});
