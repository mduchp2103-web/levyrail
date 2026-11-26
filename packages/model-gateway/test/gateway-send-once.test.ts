// Codex review of #147 at 8d1f121: a second send of one preparation is a local refusal
// (already_sent), never a provider outcome, whether the first call is pending or unknown.
import { describe, expect, it } from "vitest";
import {
  type GenerateRequest,
  HAIKU_5_5_LIMITS,
  HAIKU_5_5_V1,
  ModelGateway,
  type ModelProvider,
  type ProviderResult,
} from "../src/index.js";

const req: GenerateRequest = { system: "s", prompt: "p" };
const config = {
  model: "claude-haiku-5-5",
  prices: HAIKU_5_5_V1,
  limits: HAIKU_5_5_LIMITS,
  maxInputTokens: 90_000,
  maxOutputTokens: 4_000,
};

describe("one preparation, one call", () => {
  it("a re-entrant send while the first call is pending is already_sent; one hit", async () => {
    let finish: (r: ProviderResult) => void = () => undefined;
    let hits = 0;
    const provider: ModelProvider = {
      countTokens: () => Promise.resolve(1),
      generate: () => {
        hits += 1;
        return new Promise<ProviderResult>((r) => {
          finish = r;
        });
      },
    };
    const g = new ModelGateway(provider, config);
    const p = await g.prepare("claude-haiku-5-5", req);
    if (!p.ok) throw new Error("not prepared");
    const first = g.send(p, req);
    expect(await g.send(p, req)).toEqual({ kind: "refused", reason: "already_sent" });
    finish({ kind: "unknown", requestId: "req_1", reason: "timeout" });
    expect(await first).toEqual({ kind: "unknown", requestId: "req_1", reason: "timeout" });
    expect(hits).toBe(1);
  });

  it("reuse after an unknown outcome is already_sent, never failed; one hit", async () => {
    let hits = 0;
    const provider: ModelProvider = {
      countTokens: () => Promise.resolve(1),
      generate: () => {
        hits += 1;
        return Promise.resolve({ kind: "unknown", requestId: null, reason: "timeout" });
      },
    };
    const g = new ModelGateway(provider, config);
    const p = await g.prepare("claude-haiku-5-5", req);
    if (!p.ok) throw new Error("not prepared");
    expect((await g.send(p, req)).kind).toBe("unknown");
    for (let i = 0; i < 3; i++) {
      const again = await g.send(p, req);
      expect(again).toEqual({ kind: "refused", reason: "already_sent" });
      expect(again.kind).not.toBe("failed");
    }
    expect(hits).toBe(1);
  });
});
