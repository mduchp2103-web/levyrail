// LEV-004a-2 (independent review of 2e67323): the Anthropic provider against a local fake HTTP
// server — never the real API. Each case counts the requests the server received.
import { once } from "node:events";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AnthropicProvider,
  HAIKU_5_5_LIMITS,
  HAIKU_5_5_V1,
  MAX_NONSTREAMING_OUTPUT_TOKENS,
  ModelGateway,
  type ModelProvider,
  type GenerateRequest,
  generationDeadlineMs,
} from "../src/index.js";

const req: GenerateRequest = { system: "s", prompt: "p" };
const KEY = "sk-ant-api03-test-secret-value";
type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;
let handler: Handler;
const hits: { path: string; body: Record<string, unknown> }[] = [];
let base = "";
const server = createServer((r, res) => {
  const chunks: Buffer[] = [];
  r.on("data", (c: Buffer) => chunks.push(c));
  r.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    hits.push({
      path: r.url ?? "",
      body: body === "" ? {} : (JSON.parse(body) as Record<string, unknown>),
    });
    handler(r, res, body);
  });
});

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
afterEach(() => {
  hits.length = 0;
  vi.unstubAllEnvs();
});

const provider = (deadline = 1_000) =>
  new AnthropicProvider(
    { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: base, LEVYRAIL_ENV: "development" },
    () => deadline,
  );
const ok = (usage: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [{ type: "text", text: "Hello" }],
    stop_reason: "end_turn",
    usage,
    ...extra,
  });
const json = (res: ServerResponse, status: number, body: string, id = "req_1") => {
  res.writeHead(status, { "content-type": "application/json", "request-id": id }).end(body);
};

describe("one request at most, with every priced dimension pinned", () => {
  it("a 200 is succeeded with its request id; the request asks for standard capacity, no tools", async () => {
    handler = (_r, res) => {
      json(res, 200, ok({ input_tokens: 10, output_tokens: 5 }));
    };
    expect(await provider().generate("claude-haiku-5-5", 16, req)).toEqual({
      kind: "succeeded",
      requestId: "req_1",
      text: "Hello",
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.body).toMatchObject({ service_tier: "standard_only", max_tokens: 16 });
    expect(Object.keys(hits[0]?.body ?? {}).sort()).toEqual(
      ["max_tokens", "messages", "model", "service_tier", "system"].sort(),
    );
  });

  it("a redirect is never followed: one POST, outcome unknown", async () => {
    handler = (_r, res) => {
      res.writeHead(307, { location: "/v1/messages-again" }).end();
    };
    const r = await provider().generate("claude-haiku-5-5", 16, req);
    expect(r.kind).toBe("unknown");
    expect(hits.map((h) => h.path)).toEqual(["/v1/messages"]);
  });

  it("a body that stalls after the headers ends as unknown at the deadline", async () => {
    handler = (_r, res) => {
      res.writeHead(200, { "content-type": "application/json", "request-id": "req_stall" });
      res.write('{"id":"msg_1",'); // and never more
    };
    const start = Date.now();
    const r = await provider(300).generate("claude-haiku-5-5", 16, req);
    expect(r).toEqual({ kind: "unknown", requestId: "req_stall", reason: "timeout" });
    expect(Date.now() - start).toBeLessThan(3_000);
  });

  it("an unusable body keeps the request id; bad usage is unknown, never an exception", async () => {
    for (const body of [
      "{not json",
      ok({ input_tokens: 1.5, output_tokens: 1 }),
      ok({ input_tokens: 1 }),
    ]) {
      handler = (_r, res) => {
        json(res, 200, body, "req_known");
      };
      expect(await provider().generate("claude-haiku-5-5", 16, req)).toEqual({
        kind: "unknown",
        requestId: "req_known",
        reason: "response_unusable",
      });
    }
  });

  it("usage with an unpriced dimension (cache, server tools, priority) is unknown, never a lower cost", async () => {
    for (const usage of [
      { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 400_000 },
      { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 1 },
      { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 1 } },
      { input_tokens: 10, output_tokens: 5, service_tier: "priority" },
    ]) {
      handler = (_r, res) => {
        json(res, 200, ok(usage));
      };
      expect(await provider().generate("claude-haiku-5-5", 16, req)).toEqual({
        kind: "unknown",
        requestId: "req_1",
        reason: "unpriced_usage",
      });
    }
  });

  it("429 is one hit and failed; 529 and 500 are one hit and unknown; the key is never in a result", async () => {
    for (const [status, kind] of [
      [429, "failed"],
      [529, "unknown"],
      [500, "unknown"],
    ] as const) {
      hits.length = 0;
      handler = (_r, res) => {
        res.writeHead(status, {
          "x-should-retry": "true",
          "retry-after": "0",
          "request-id": "req_e",
        });
        res.end(JSON.stringify({ type: "error", error: { type: "x", message: KEY } }));
      };
      const r = await provider().generate("claude-haiku-5-5", 16, req);
      expect([r.kind, hits.length]).toEqual([kind, 1]);
      expect(JSON.stringify(r)).not.toContain(KEY);
    }
  });
});

describe("configuration the transport can honour", () => {
  it("refuses ANTHROPIC_CUSTOM_HEADERS and a plain-http base URL outside development", () => {
    vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "anthropic-beta: some-unpriced-feature");
    expect(() => provider()).toThrow("ANTHROPIC_CUSTOM_HEADERS must not be set");
    vi.unstubAllEnvs();
    expect(
      () =>
        new AnthropicProvider({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: "http://x.example" }),
    ).toThrow("https");
  });

  it("output limits fit a non-streaming call; the deadline grows with max_tokens", () => {
    const config = {
      model: "claude-haiku-5-5",
      prices: HAIKU_5_5_V1,
      limits: HAIKU_5_5_LIMITS,
      maxInputTokens: 90_000,
      maxOutputTokens: MAX_NONSTREAMING_OUTPUT_TOKENS + 1,
    };
    const fake: ModelProvider = {
      countTokens: () => Promise.resolve(1),
      generate: () => Promise.reject(new Error("unused")),
    };
    expect(() => new ModelGateway(fake, config)).toThrow("non-streaming");
    expect(generationDeadlineMs(100)).toBe(60_000);
    expect(generationDeadlineMs(4_000)).toBe(142_500);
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
    expect((await g.send({ ...p, capMicros: 0n }, req)).kind).toBe("failed");
    expect((await g.send({ ...p, priceVersion: "forged" }, req)).kind).toBe("failed");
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
