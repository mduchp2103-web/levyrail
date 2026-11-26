// LEV-004a-2: the gateway and the Anthropic provider, with fake providers only (no real call).
// Carried over from #115 (split per Codex) and adapted to the reservation cap of LEV-004a-1:
// the cap covers the context window, so the byte-bound cases of #115 no longer exist.
import Anthropic from "@anthropic-ai/sdk";
import { rational } from "@levyrail/money";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AnthropicProvider,
  type GenerateRequest,
  HAIKU_5_5_LIMITS,
  HAIKU_5_5_V1,
  type ModelProvider,
  ModelGateway,
  type ProviderResult,
  classify,
  loadGatewayConfig,
} from "../src/index.js";

const req: GenerateRequest = { system: "Write a short post.", prompt: "Topic: tea" };
const config = {
  model: "claude-haiku-5-5",
  prices: HAIKU_5_5_V1,
  limits: HAIKU_5_5_LIMITS,
  maxInputTokens: 90_000,
  maxOutputTokens: 4_000,
};
const CAP = 510_000n; // 1M input at 0.50 + 4 000 output at 2.50 USD/MTok, in micro-USD

class Recorder implements ModelProvider {
  readonly sent: { maxTokens: number; req: GenerateRequest }[] = [];
  counted: GenerateRequest[] = [];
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
  countTokens(_m: string, r: GenerateRequest): Promise<number> {
    this.counted.push(r);
    return this.tokens instanceof Error
      ? Promise.reject(this.tokens)
      : Promise.resolve(this.tokens);
  }
  generate(_m: string, maxTokens: number, r: GenerateRequest): Promise<ProviderResult> {
    this.sent.push({ maxTokens, req: r });
    return Promise.resolve(this.result);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("prepare", () => {
  it("caps at the context window whatever the estimate; too long, unmeasurable or another model → refused", async () => {
    const ok = await new ModelGateway(new Recorder(1_000), config).prepare("claude-haiku-5-5", req);
    expect(ok).toEqual({
      ok: true,
      inputTokens: 1_000,
      capInputTokens: 1_000_000,
      maxTokens: 4_000,
      capMicros: CAP,
      priceVersion: HAIKU_5_5_V1.id,
    });
    // An underestimating count changes nothing in the cap.
    const low = await new ModelGateway(new Recorder(1), config).prepare("claude-haiku-5-5", req);
    expect(low).toMatchObject({ ok: true, capMicros: CAP });
    for (const [provider, model, reason] of [
      [new Recorder(90_001), "claude-haiku-5-5", "input_too_long"],
      [new Recorder(new Error("down")), "claude-haiku-5-5", "token_count_unavailable"],
      [new Recorder(-1), "claude-haiku-5-5", "token_count_unavailable"],
      [new Recorder(1.5), "claude-haiku-5-5", "token_count_unavailable"],
      [new Recorder(10), "claude-opus-5-5", "model_not_allowed"],
    ] as const) {
      expect(await new ModelGateway(provider, config).prepare(model, req)).toEqual({
        ok: false,
        reason,
      });
      expect(provider.sent).toEqual([]);
    }
  });

  it("the request is copied before counting: a change during the count is neither counted nor sent", async () => {
    const live = { ...req };
    const p = new Recorder();
    const slow: ModelProvider = {
      countTokens: async (m, r) => {
        const n = await p.countTokens(m, r);
        live.prompt = `${live.prompt} — and much more`;
        return n;
      },
      generate: (m, max, r) => p.generate(m, max, r),
    };
    const g = new ModelGateway(slow, config);
    const prepared = await g.prepare("claude-haiku-5-5", live);
    if (!prepared.ok) throw new Error("not prepared");
    expect(p.counted).toEqual([req]);
    expect((await g.send(prepared, live)).kind).toBe("failed");
    expect((await g.send(prepared, req)).kind).toBe("succeeded");
    expect(p.sent).toEqual([{ maxTokens: 4_000, req }]);
  });
});

describe("send", () => {
  it("one call with the prepared request; usage, request id and metered cost recorded", async () => {
    const p = new Recorder();
    const g = new ModelGateway(p, config);
    const prepared = await g.prepare("claude-haiku-5-5", req);
    if (!prepared.ok) throw new Error("not prepared");
    expect(await g.send(prepared, req)).toMatchObject({
      kind: "succeeded",
      requestId: "req_fake_1",
      usage: { inputTokens: 1_000, outputTokens: 2_000 },
      meteredMicros: rational(1_100n),
    });
    expect(p.sent).toHaveLength(1);
  });

  it("another prompt, a forged limit, a foreign or reused preparation → refused, nothing sent", async () => {
    const p = new Recorder();
    const g = new ModelGateway(p, config);
    const other = new ModelGateway(p, config);
    const prepared = await g.prepare("claude-haiku-5-5", req);
    if (!prepared.ok) throw new Error("not prepared");
    const refused = {
      kind: "failed",
      requestId: null,
      errorClass: "request_not_prepared",
      httpStatus: null,
    };
    expect(await g.send(prepared, { ...req, prompt: `${req.prompt}!` })).toEqual(refused);
    expect(await g.send(prepared, { ...req, system: "x" })).toEqual(refused);
    expect(await g.send({ ...prepared, maxTokens: 64_000 }, req)).toEqual(refused);
    expect(await other.send(prepared, req)).toEqual(refused);
    expect(p.sent).toEqual([]);
    expect((await g.send(prepared, req)).kind).toBe("succeeded");
    expect(await g.send(prepared, req)).toEqual(refused);
    expect(p.sent).toHaveLength(1);
  });

  it("an unknown outcome is returned once and never called again; a provider throw is unknown", async () => {
    const p = new Recorder(1_000, { kind: "unknown", requestId: null, reason: "timeout" });
    const g = new ModelGateway(p, config);
    const prepared = await g.prepare("claude-haiku-5-5", req);
    if (!prepared.ok) throw new Error("not prepared");
    expect(await g.send(prepared, req)).toEqual({
      kind: "unknown",
      requestId: null,
      reason: "timeout",
    });
    expect(p.sent).toHaveLength(1);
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

describe("configuration", () => {
  it("limits within the model's published limits; constructor and loader agree", () => {
    for (const bad of [
      { maxInputTokens: 0 },
      { maxInputTokens: 1_000_001 },
      { maxOutputTokens: 0 },
      { maxOutputTokens: 128_001 },
      { model: "claude-opus-5-5" },
    ])
      expect(() => new ModelGateway(new Recorder(), { ...config, ...bad })).toThrow();
    expect(loadGatewayConfig({}, HAIKU_5_5_V1, HAIKU_5_5_LIMITS)).toMatchObject({
      model: "claude-haiku-5-5",
      maxInputTokens: 90_000,
      maxOutputTokens: 4_000,
    });
    expect(
      () =>
        new ModelGateway(
          new Recorder(),
          loadGatewayConfig(
            { LEVYRAIL_GEN_MAX_OUTPUT_TOKENS: "200000" },
            HAIKU_5_5_V1,
            HAIKU_5_5_LIMITS,
          ),
        ),
    ).toThrow();
    expect(() =>
      loadGatewayConfig({ LEVYRAIL_GEN_MAX_INPUT_TOKENS: "1e5" }, HAIKU_5_5_V1, HAIKU_5_5_LIMITS),
    ).toThrow();
  });
});

describe("Anthropic provider outcome mapping", () => {
  const apiError = (status: number, type: string, id = "req_x") =>
    Anthropic.APIError.generate(
      status,
      { type: "error", error: { type, message: "x" } },
      "x",
      new Headers({ "request-id": id }),
    );

  it("documented 4xx rejections are failed with fixed classes; timeouts, 529 and anything else are unknown", () => {
    expect(classify(new Anthropic.APIConnectionTimeoutError())).toMatchObject({
      kind: "unknown",
      reason: "timeout",
    });
    expect(classify(new Anthropic.APIConnectionError({ message: "reset" }))).toMatchObject({
      kind: "unknown",
      reason: "connection_error",
    });
    const classes: [number, string][] = [
      [400, "invalid_request"],
      [401, "authentication"],
      [403, "permission"],
      [404, "not_found"],
      [413, "request_too_large"],
      [429, "rate_limit"],
    ];
    for (const [status, errorClass] of classes)
      expect(classify(apiError(status, "<script>sk-ant-leak</script>"))).toEqual({
        kind: "failed",
        requestId: "req_x",
        errorClass,
        httpStatus: status,
      });
    for (const status of [402, 408, 409, 410, 422, 500, 502, 503, 504, 529])
      expect(classify(apiError(status, "x"))).toEqual({
        kind: "unknown",
        requestId: "req_x",
        reason: `http_${String(status)}`,
      });
  });

  it("the API key never reaches logs or errors; no key → refuses to start", async () => {
    const KEY = "sk-ant-api03-test-secret-value";
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    expect(() => new AnthropicProvider({})).toThrow("ANTHROPIC_API_KEY is not set");
    // A closed local port: the call fails without leaving the machine.
    const provider = new AnthropicProvider(
      {
        ANTHROPIC_API_KEY: KEY,
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
        LEVYRAIL_ENV: "development",
      },
      () => 2_000,
    );
    const r = await provider.generate("claude-haiku-5-5", 16, req);
    expect(r.kind).toBe("unknown");
    expect(JSON.stringify(r)).not.toContain(KEY);
    for (const spy of logs)
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(KEY);
  });
});
