// LEV-004a-2 (independent review of 2e67323): the gateway's sealed preparation and its output
// limit, with a fake provider — never the real API.
import { describe, expect, it } from "vitest";
import {
  HAIKU_5_5_LIMITS,
  HAIKU_5_5_V1,
  MAX_NONSTREAMING_OUTPUT_TOKENS,
  ModelGateway,
  type ModelProvider,
} from "../src/index.js";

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
