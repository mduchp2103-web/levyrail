// LEV-004a-2 (independent review of 2e67323): the gateway's sealed preparation and its output
// limit, with a fake provider — never the real API.
import { describe, expect, it } from "vitest";
import {
  type GenerateRequest,
  HAIKU_5_5_LIMITS,
  HAIKU_5_5_V1,
  MAX_NONSTREAMING_OUTPUT_TOKENS,
  ModelGateway,
  type ModelProvider,
} from "../src/index.js";

const req: GenerateRequest = { system: "s", prompt: "p" };

describe("output limits", () => {
  it("fit a non-streaming call", () => {
    const fake: ModelProvider = {
      countTokens: () => Promise.resolve(1),
      generate: () => Promise.reject(new Error("unused")),
    };
    const config = {
      model: "claude-haiku-5-5",
      prices: HAIKU_5_5_V1,
      limits: HAIKU_5_5_LIMITS,
      maxInputTokens: 90_000,
      maxOutputTokens: MAX_NONSTREAMING_OUTPUT_TOKENS + 1,
    };
    expect(() => new ModelGateway(fake, config)).toThrow("non-streaming");
  });
});

describe("the preparation is sealed", () => {
  it("frozen, and a copy with another cap or price version is refused before any call", async () => {
    let calls = 0;
    const fake: ModelProvider = {
      countTokens: () => Promise.resolve(1),
      generate: () => {
        calls++;
        return Promise.resolve({ kind: "unknown", requestId: null, reason: "x" });
      },
    };
    const g = new ModelGateway(fake, {
      model: "claude-haiku-5-5",
      prices: HAIKU_5_5_V1,
      limits: HAIKU_5_5_LIMITS,
      maxInputTokens: 90_000,
      maxOutputTokens: 4_000,
    });
    const p = await g.prepare("claude-haiku-5-5", req);
    if (!p.ok) throw new Error("not prepared");
    expect(Object.isFrozen(p)).toBe(true);
    expect((await g.send({ ...p, capMicros: 0n }, req)).kind).toBe("refused");
    expect((await g.send({ ...p, priceVersion: "forged" }, req)).kind).toBe("refused");
    expect(calls).toBe(0);
  });

  it("usage the cost function refuses becomes unknown with the request id, never an exception", async () => {
    const fake: ModelProvider = {
      countTokens: () => Promise.resolve(1),
      generate: () =>
        Promise.resolve({
          kind: "succeeded",
          requestId: "req_bad",
          text: "x",
          stopReason: "end_turn",
          usage: { inputTokens: -1, outputTokens: 1 },
        }),
    };
    const g = new ModelGateway(fake, {
      model: "claude-haiku-5-5",
      prices: HAIKU_5_5_V1,
      limits: HAIKU_5_5_LIMITS,
      maxInputTokens: 90_000,
      maxOutputTokens: 4_000,
    });
    const p = await g.prepare("claude-haiku-5-5", req);
    if (!p.ok) throw new Error("not prepared");
    expect(await g.send(p, req)).toEqual({
      kind: "unknown",
      requestId: "req_bad",
      reason: "usage_invalid",
    });
  });
});
