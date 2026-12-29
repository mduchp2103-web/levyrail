// F13-11: a usage field that nobody priced, whatever its name, is never metered as if it were free, and
// an answer with no request id is not a metered success. A local stand-in for the provider.
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AnthropicProvider } from "../src/index.js";

let usage: Record<string, unknown> = {};
let id: string | undefined;
const server = createServer((_req, res) => {
  res.writeHead(200, {
    "content-type": "application/json",
    ...(id === undefined ? {} : { "request-id": id }),
  });
  const content = [{ type: "text", text: "Hello" }];
  res.end(
    JSON.stringify({
      content,
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5, ...usage },
    }),
  );
});
let base = "";
beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const generate = (extra: Record<string, unknown>, requestId: string | undefined = "req_1") => {
  usage = extra;
  id = requestId;
  return new AnthropicProvider(
    { ANTHROPIC_API_KEY: "stand-in", ANTHROPIC_BASE_URL: base, LEVYRAIL_ENV: "development" },
    () => 2_000,
  ).generate("claude-haiku-5-5", 16, { system: "s", prompt: "p" });
};

describe("usage is priced by a list of what is known", () => {
  it.each([
    ["a count nobody knows", { image_tokens: 3 }],
    ["a count written as text", { image_tokens: "3" }],
    ["a mode nobody knows", { batch_mode: "late" }],
    ["a flag", { long_context: true }],
    ["a list", { iterations: [{ input_tokens: 9 }] }],
    ["a breakdown with a count", { cache_creation: { ephemeral_1h_input_tokens: 7 } }],
    ["a tool nobody knows", { server_tool_use: { new_tool_requests: 1 } }],
  ])("%s: unknown", async (_name, extra) => {
    expect(await generate(extra)).toEqual({
      kind: "unknown",
      requestId: "req_1",
      reason: "unpriced_usage",
    });
  });

  it("every field the provider sends today, with nothing beyond the priced counts: succeeded", async () => {
    const r = await generate({
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      inference_geo: "global",
      output_tokens_details: { thinking_tokens: 4 },
      server_tool_use: null,
      service_tier: "standard",
      speed: "standard",
    });
    expect(r).toMatchObject({ kind: "succeeded", usage: { inputTokens: 10, outputTokens: 5 } });
  });

  it("a new field that says nothing changes nothing", async () => {
    expect((await generate({ image_tokens: 0, other: null })).kind).toBe("succeeded");
  });
});

it.each([[undefined], [""]])(
  "no request id (%s): unknown, never a metered success",
  async (none) => {
    usage = {};
    id = none;
    const r = await new AnthropicProvider(
      { ANTHROPIC_API_KEY: "stand-in", ANTHROPIC_BASE_URL: base, LEVYRAIL_ENV: "development" },
      () => 2_000,
    ).generate("claude-haiku-5-5", 16, { system: "s", prompt: "p" });
    expect(r).toEqual({ kind: "unknown", requestId: null, reason: "no_request_id" });
  },
);
