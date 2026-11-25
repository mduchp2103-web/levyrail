// LEV-004a: prices, cost cap and the gateway, with a fake provider only (no real API call).
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AnthropicProvider,
  type GenerateRequest,
  HAIKU_5_5_V1,
  type ModelProvider,
  ModelGateway,
  type ProviderResult,
  classify,
  costCapMicros,
  loadGatewayConfig,
  meteredMicros,
  tierFor,
} from "../src/index.js";

const req: GenerateRequest = { system: "Write a short post.", prompt: "Topic: tea" };

class FakeProvider implements ModelProvider {
  calls = 0;
  constructor(
    public tokens: number | Error = 1_000,
    public result: ProviderResult = {
      kind: "succeeded",
      requestId: "req_fake_1",
      text: "Hello",
      stopReason: "end_turn",
      usage: { inputTokens: 1_000, outputTokens: 2_000 },
    },
  ) {}
  countTokens(): Promise<number> {
    return this.tokens instanceof Error
      ? Promise.reject(this.tokens)
      : Promise.resolve(this.tokens);
  }
  generate(): Promise<ProviderResult> {
    this.calls++;
    return Promise.resolve(this.result);
  }
}

const config = {
  model: "claude-haiku-5-5",
  prices: HAIKU_5_5_V1,
  maxInputTokens: 90_000,
  maxOutputTokens: 4_000,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("price tiers", () => {
  it("the 100K boundary: ≤ 100 000 is the low tier, above is the high tier; unknown is high", () => {
    expect(tierFor(HAIKU_5_5_V1, 100_000).inputMicrosPerMTok).toBe(100_000n);
    expect(tierFor(HAIKU_5_5_V1, 100_001).inputMicrosPerMTok).toBe(500_000n);
    expect(tierFor(HAIKU_5_5_V1, undefined).outputMicrosPerMTok).toBe(2_500_000n);
  });

  it("caps round up to the micro-unit and use bigint only", () => {
    // 1 input token at 0.10 USD/MTok = 0.1 micro → rounds up to 1.
    expect(costCapMicros(HAIKU_5_5_V1, 1, 0, 90_000)).toBe(1n);
    // 1000 in + 4000 out, low tier: (1000×100000 + 4000×500000)/1e6 = 2100 exactly.
    expect(costCapMicros(HAIKU_5_5_V1, 1_000, 4_000, 90_000)).toBe(2_100n);
    // 1001 in: 2100.1 → 2101.
    expect(costCapMicros(HAIKU_5_5_V1, 1_001, 4_000, 90_000)).toBe(2_101n);
    // Unknown length: bounded by the input limit, priced at the high tier.
    expect(costCapMicros(HAIKU_5_5_V1, undefined, 4_000, 90_000)).toBe(45_000n + 10_000n);
    expect(typeof costCapMicros(HAIKU_5_5_V1, 10, 10, 90_000)).toBe("bigint");
  });

  it("metered cost follows the actual prompt tier and rounds up", () => {
    expect(meteredMicros(HAIKU_5_5_V1, { inputTokens: 1_000, outputTokens: 2_000 })).toBe(1_100n);
    expect(meteredMicros(HAIKU_5_5_V1, { inputTokens: 100_001, outputTokens: 0 })).toBe(50_001n);
  });
});

describe("gateway", () => {
  it("prepare: cap from the measured prompt; too long, unmeasurable or another model → refused, nothing sent", async () => {
    const ok = await new ModelGateway(new FakeProvider(1_000), config).prepare(
      "claude-haiku-5-5",
      req,
    );
    expect(ok).toEqual({
      ok: true,
      inputTokens: 1_000,
      maxTokens: 4_000,
      capMicros: 2_100n,
      priceVersion: HAIKU_5_5_V1.id,
    });
    for (const [provider, model, reason] of [
      [new FakeProvider(90_001), "claude-haiku-5-5", "input_too_long"],
      [new FakeProvider(new Error("down")), "claude-haiku-5-5", "token_count_unavailable"],
      [new FakeProvider(10), "claude-opus-5-5", "model_not_allowed"],
    ] as const) {
      const r = await new ModelGateway(provider, config).prepare(model, req);
      expect(r).toEqual({ ok: false, reason });
      expect(provider.calls).toBe(0);
    }
  });

  it("send: one call; usage and request id recorded; metered from usage", async () => {
    const p = new FakeProvider();
    const g = new ModelGateway(p, config);
    const prepared = await g.prepare("claude-haiku-5-5", req);
    if (!prepared.ok) throw new Error("not prepared");
    const r = await g.send(prepared, req);
    expect(r).toMatchObject({
      kind: "succeeded",
      requestId: "req_fake_1",
      usage: { inputTokens: 1_000, outputTokens: 2_000 },
      meteredMicros: 1_100n,
    });
    expect(p.calls).toBe(1);
  });

  it("a timeout is unknown and is not called again; a provider throw is unknown too", async () => {
    const p = new FakeProvider(1_000, { kind: "unknown", requestId: null, reason: "timeout" });
    const g = new ModelGateway(p, config);
    const prepared = await g.prepare("claude-haiku-5-5", req);
    if (!prepared.ok) throw new Error("not prepared");
    expect(await g.send(prepared, req)).toEqual({
      kind: "unknown",
      requestId: null,
      reason: "timeout",
    });
    expect(p.calls).toBe(1);
    const throwing: ModelProvider = {
      countTokens: () => Promise.resolve(1),
      generate: () => Promise.reject(new Error("boom")),
    };
    const g2 = new ModelGateway(throwing, config);
    const p2 = await g2.prepare("claude-haiku-5-5", req);
    if (!p2.ok) throw new Error("not prepared");
    expect((await g2.send(p2, req)).kind).toBe("unknown");
  });
});

describe("Anthropic provider outcome mapping", () => {
  const apiError = (status: number, type: string) =>
    Anthropic.APIError.generate(
      status,
      { type: "error", error: { type, message: "x" } },
      "x",
      new Headers({ "request-id": "req_x" }),
    );

  it("timeouts and lost connections are unknown; documented 4xx rejections are certain failures; 529 and other 5xx unknown", () => {
    expect(classify(new Anthropic.APIConnectionTimeoutError())).toMatchObject({
      kind: "unknown",
      reason: "timeout",
    });
    expect(classify(new Anthropic.APIConnectionError({ message: "reset" }))).toMatchObject({
      kind: "unknown",
      reason: "connection_error",
    });
    expect(classify(apiError(400, "invalid_request_error"))).toMatchObject({
      kind: "failed",
      httpStatus: 400,
    });
    expect(classify(apiError(429, "rate_limit_error"))).toMatchObject({
      kind: "failed",
      httpStatus: 429,
    });
    expect(classify(apiError(529, "overloaded_error"))).toMatchObject({
      kind: "unknown",
      reason: "http_529",
    });
    expect(classify(apiError(500, "api_error"))).toMatchObject({
      kind: "unknown",
      reason: "http_500",
    });
    expect(classify(apiError(408, "timeout_error"))).toMatchObject({ kind: "unknown" });
  });

  it("the API key never reaches logs or errors; no key → refuses to start", async () => {
    const KEY = "sk-ant-api03-test-secret-value";
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    expect(() => new AnthropicProvider({})).toThrow("ANTHROPIC_API_KEY is not set");
    // Point the client at a closed port: the call fails without leaving the machine.
    const provider = new AnthropicProvider(
      { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: "http://127.0.0.1:9" },
      2_000,
    );
    const r = await provider.generate("claude-haiku-5-5", 16, req);
    expect(r.kind).toBe("unknown");
    expect(JSON.stringify(r)).not.toContain(KEY);
    for (const spy of logs)
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(KEY);
  });

  it("configuration keeps the input limit below the 100K tier", () => {
    expect(loadGatewayConfig({}, HAIKU_5_5_V1)).toMatchObject({
      model: "claude-haiku-5-5",
      maxInputTokens: 90_000,
    });
    expect(() =>
      loadGatewayConfig({ LEVYRAIL_GEN_MAX_INPUT_TOKENS: "100000" }, HAIKU_5_5_V1),
    ).toThrow(/below 100000/);
  });
});
