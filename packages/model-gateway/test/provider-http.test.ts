// LEV-004a-2 (independent review of 2e67323): the Anthropic provider against a local fake HTTP
// server — never the real API. Each case counts the requests the server received.
import { once } from "node:events";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AnthropicProvider, type GenerateRequest, generationDeadlineMs } from "../src/index.js";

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

  it("the deadline grows with max_tokens", () => {
    expect(generationDeadlineMs(100)).toBe(60_000);
    expect(generationDeadlineMs(4_000)).toBe(142_500);
  });
});

describe("Codex review of #146 at f417e76", () => {
  it("usage with an unpriced speed or region is unknown, never a metered success", async () => {
    for (const usage of [
      { input_tokens: 10, output_tokens: 5, speed: "fast" },
      { input_tokens: 10, output_tokens: 5, inference_geo: "us" },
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
    for (const usage of [
      { input_tokens: 10, output_tokens: 5, speed: "standard", inference_geo: "global" },
      { input_tokens: 10, output_tokens: 5, speed: null, inference_geo: null },
    ]) {
      handler = (_r, res) => {
        json(res, 200, ok(usage));
      };
      expect((await provider().generate("claude-haiku-5-5", 16, req)).kind).toBe("succeeded");
    }
  });

  it("an oversized token-count or error body is bounded before the SDK parses it", async () => {
    const big = `{"x":"${"a".repeat(5 * 1024 * 1024)}"}`;
    handler = (_r, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(big);
    };
    await expect(provider().countTokens("claude-haiku-5-5", req)).rejects.toThrow();
    // The class still comes from the status alone (a 400 is a documented rejection); nothing
    // from the oversized body reaches the result.
    for (const [status, kind] of [
      [400, "failed"],
      [500, "unknown"],
    ] as const) {
      handler = (_r, res) => {
        json(res, status, big, "req_big");
      };
      hits.length = 0;
      const r = await provider().generate("claude-haiku-5-5", 16, req);
      expect(r.kind).toBe(kind);
      expect(JSON.stringify(r)).not.toContain("aaaa");
      expect(hits).toHaveLength(1);
    }
    // A declared length over the limit: the body is refused, the request id is kept, no resend.
    handler = (_r, res) => {
      res
        .writeHead(200, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(big)),
          "request-id": "req_declared",
        })
        .end(big);
    };
    hits.length = 0;
    expect(await provider().generate("claude-haiku-5-5", 16, req)).toEqual({
      kind: "unknown",
      requestId: "req_declared",
      reason: "response_unusable",
    });
    expect(hits).toHaveLength(1);
  });
});

describe("independent review of #151 at 3499534", () => {
  it("a final status outside 200–599 is unknown with the received request id, one hit", async () => {
    let hits600 = 0;
    const raw = createNetServer((sock) => {
      sock.once("data", () => {
        hits600 += 1;
        sock.end(
          "HTTP/1.1 600 Weird\r\nrequest-id: req_600\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok",
        );
      });
    });
    raw.listen(0, "127.0.0.1");
    await once(raw, "listening");
    try {
      const p = new AnthropicProvider(
        {
          ANTHROPIC_API_KEY: KEY,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${String((raw.address() as AddressInfo).port)}`,
          LEVYRAIL_ENV: "development",
        },
        () => 1_000,
      );
      expect(await p.generate("claude-haiku-5-5", 16, req)).toEqual({
        kind: "unknown",
        requestId: "req_600",
        reason: "http_600",
      });
      expect(hits600).toBe(1);
    } finally {
      raw.close();
    }
  });
});
