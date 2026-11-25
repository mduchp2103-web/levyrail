// LEV-004a: findings of the Codex review of #115 at 23d9b75 (fake provider only, no real call).
import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import {
  type GenerateRequest,
  HAIKU_5_5_V1,
  type ModelProvider,
  ModelGateway,
  FRAMING_TOKENS,
  type ProviderResult,
  classify,
  costCapMicros,
  inputUpperBound,
  loadGatewayConfig,
} from "../src/index.js";

const req: GenerateRequest = { system: "Write a short post.", prompt: "Topic: tea" };
const config = {
  model: "claude-haiku-5-5",
  prices: HAIKU_5_5_V1,
  maxInputTokens: 90_000,
  maxOutputTokens: 4_000,
};

class Recorder implements ModelProvider {
  readonly sent: { maxTokens: number; req: GenerateRequest }[] = [];
  countTokens(_model: string, r: GenerateRequest) {
    return Promise.resolve(r.prompt.length);
  }
  generate(_model: string, maxTokens: number, r: GenerateRequest): Promise<ProviderResult> {
    this.sent.push({ maxTokens, req: r });
    return Promise.resolve({
      kind: "succeeded",
      requestId: `req_${String(this.sent.length)}`,
      text: "ok",
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 10 },
    });
  }
}

describe("the call is the prepared request", () => {
  it("another prompt, a forged output limit, a foreign or reused preparation → refused, nothing sent", async () => {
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
    // A longer prompt than the one measured.
    expect(await g.send(prepared, { ...req, prompt: `${req.prompt} and a lot more` })).toEqual(
      refused,
    );
    expect(await g.send(prepared, { ...req, system: "Something else" })).toEqual(refused);
    // A copied preparation with a larger output limit.
    expect(await g.send({ ...prepared, maxTokens: 64_000 }, req)).toEqual(refused);
    // A preparation from another gateway.
    expect(await other.send(prepared, req)).toEqual(refused);
    expect(p.sent).toEqual([]);
    // The prepared request goes out once, with the prepared limit; a second send is refused.
    expect((await g.send(prepared, req)).kind).toBe("succeeded");
    expect(await g.send(prepared, req)).toEqual(refused);
    expect(p.sent).toEqual([{ maxTokens: 4_000, req }]);
  });
});

describe("the input limit at construction", () => {
  it("a direct configuration at or above the 100K boundary is refused, as in the loader", () => {
    for (const maxInputTokens of [100_000, 150_000])
      expect(() => new ModelGateway(new Recorder(), { ...config, maxInputTokens })).toThrow(
        /below 100000/,
      );
    expect(
      () => new ModelGateway(new Recorder(), { ...config, maxInputTokens: 99_999 }),
    ).not.toThrow();
    expect(() =>
      loadGatewayConfig({ LEVYRAIL_GEN_MAX_INPUT_TOKENS: "150000" }, HAIKU_5_5_V1),
    ).toThrow(/LEVYRAIL_GEN_MAX_INPUT_TOKENS must stay below 100000/);
  });
});

describe("outcome mapping", () => {
  const apiError = (status: number, type: string) =>
    Anthropic.APIError.generate(
      status,
      { type: "error", error: { type, message: "x" } },
      "x",
      new Headers({ "request-id": "req_x" }),
    );

  it("error classes are fixed; provider text never becomes a class", () => {
    const r = classify(apiError(400, "<script>sk-ant-leak</script>"));
    expect(r).toEqual({
      kind: "failed",
      requestId: "req_x",
      errorClass: "invalid_request",
      httpStatus: 400,
    });
  });

  it("only documented request rejections are failed; any other status is unknown", () => {
    for (const status of [400, 401, 403, 404, 413, 429])
      expect(classify(apiError(status, "x")).kind).toBe("failed");
    for (const status of [402, 408, 409, 410, 422, 500, 502, 503, 504])
      expect(classify(apiError(status, "x"))).toMatchObject({
        kind: "unknown",
        reason: `http_${String(status)}`,
      });
  });
});

// Second review (at 1cf8043).
describe("the measured request is the sent request", () => {
  it("a change to the caller's object while counting changes neither the count nor the call", async () => {
    const live = { system: "Write a short post.", prompt: "Topic: tea" };
    const counted: GenerateRequest[] = [];
    const p = new Recorder();
    const slow: ModelProvider = {
      countTokens: async (_m, r) => {
        counted.push(r);
        live.prompt = `${live.prompt} — plus a much longer text added during the count`;
        await Promise.resolve();
        return 10;
      },
      generate: (m, max, r) => p.generate(m, max, r),
    };
    const g = new ModelGateway(slow, config);
    const prepared = await g.prepare("claude-haiku-5-5", live);
    if (!prepared.ok) throw new Error("not prepared");
    expect(counted).toEqual([req]);
    // The mutated object is not the prepared request.
    expect((await g.send(prepared, live)).kind).toBe("failed");
    expect((await g.send(prepared, req)).kind).toBe("succeeded");
    expect(p.sent).toEqual([{ maxTokens: 4_000, req }]);
  });
});

describe("a conservative input bound", () => {
  const under = (n: number): ModelProvider => ({
    countTokens: () => Promise.resolve(n), // an underestimating count
    generate: () => Promise.reject(new Error("must not be called")),
  });

  it("an underestimated count never lowers the reserved input or its tier", async () => {
    const prompt = "é".repeat(2_500); // 5 000 UTF-8 bytes
    const r = await new ModelGateway(under(10), config).prepare("claude-haiku-5-5", {
      system: "s",
      prompt,
    });
    const bound = inputUpperBound({ system: "s", prompt });
    expect(bound).toBe(1 + 5_000 + FRAMING_TOKENS);
    expect(r).toMatchObject({ ok: true, inputTokens: bound });
    if (!r.ok) throw new Error("not prepared");
    expect(r.capMicros).toBe(costCapMicros(HAIKU_5_5_V1, bound, 4_000, 90_000));
  });

  it("near the tier boundary: refused when the bound could cross the input limit", async () => {
    const tight = new ModelGateway(under(10), { ...config, maxInputTokens: 99_999 });
    const r = await tight.prepare("claude-haiku-5-5", { system: "", prompt: "x".repeat(99_800) });
    expect(r).toEqual({ ok: false, reason: "input_too_long" });
  });

  it("529 overloaded keeps its request id and is unknown", () => {
    const e = Anthropic.APIError.generate(
      529,
      { type: "error", error: { type: "overloaded_error", message: "x" } },
      "x",
      new Headers({ "request-id": "req_529" }),
    );
    expect(classify(e)).toEqual({ kind: "unknown", requestId: "req_529", reason: "http_529" });
  });
});
