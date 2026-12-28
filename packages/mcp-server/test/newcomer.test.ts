// The first try of someone who knows the API or an SDK: their name for the address is read, and a
// field with the wrong name is answered with the names that this tool takes.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as listen } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { LevyrailClient } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { apiUrlOf, ConfigError, loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

const KEY = `lr_test_agent001_${"k".repeat(42)}A`;
const A = "https://a.example.com";
const B = "https://b.example.com";

describe("the address of the API", () => {
  it.each([
    [{ LEVYRAIL_API_URL: A }, A],
    [{ LEVYRAIL_BASE_URL: B }, B],
    [{ LEVYRAIL_API_URL: "", LEVYRAIL_BASE_URL: B }, B],
    [{ LEVYRAIL_API_URL: A, LEVYRAIL_BASE_URL: B }, A],
    [{}, ""],
  ])("%j: LEVYRAIL_API_URL, else the SDKs' LEVYRAIL_BASE_URL", (env, url) => {
    expect(apiUrlOf(env)).toBe(url);
  });

  it("starts with LEVYRAIL_BASE_URL alone, and checks it by the same rule", () => {
    expect(loadConfig({ LEVYRAIL_BASE_URL: B, LEVYRAIL_API_KEY: KEY })).toBeTruthy();
    const plain = { LEVYRAIL_BASE_URL: "http://b.example.com", LEVYRAIL_API_KEY: KEY };
    expect(() => loadConfig(plain)).toThrow(ConfigError);
    expect(() => loadConfig({ LEVYRAIL_API_KEY: KEY })).toThrow("LEVYRAIL_API_URL is not set");
  });

  it("the real process asks that address both of its start questions: the usage and the contract", async () => {
    const asked: string[] = [];
    const api = listen((req, res) => {
      asked.push(`${String(req.url)} ${req.headers.authorization ?? "no key"}`);
      res.writeHead(404).end();
    }).listen(0, "127.0.0.1");
    await once(api, "listening");
    const child = spawn("pnpm", ["exec", "tsx", "src/main.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        PATH: process.env.PATH,
        LEVYRAIL_BASE_URL: `http://127.0.0.1:${String((api.address() as AddressInfo).port)}`,
        LEVYRAIL_API_KEY: KEY,
      },
    });
    try {
      const until = Date.now() + 20_000;
      while (new Set(asked).size < 2 && child.exitCode === null && Date.now() < until)
        await new Promise((r) => setTimeout(r, 50));
      expect(new Set(asked)).toEqual(new Set([`/v1/usage Bearer ${KEY}`, "/openapi.json no key"]));
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill();
      api.close();
    }
  }, 30_000);
});

describe("a field with another name", () => {
  const ask = async (name: string, args: Record<string, unknown>) => {
    const calls: unknown[] = [];
    const sdk = { verify: (b: unknown) => (calls.push(b), Promise.resolve({})) };
    const server = createServer(sdk as unknown as LevyrailClient, { apiKey: KEY, verify: true });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(r.isError).toBe(true);
    expect(calls).toEqual([]);
    return r.content[0]?.text ?? "";
  };
  const since = "2026-12-28T09:59:00.000Z";
  const type = "notion.create_page";

  it("verify with the API's `object` is told of `object_id`; nothing is sent", async () => {
    const text = await ask("verify", { type, expected: {}, since, object: { id: "secret-1" } });
    expect(text).toContain('Unrecognized: "object"');
    expect(text).toContain("takes: type, expected, object_id, since, account, idempotency_key");
    expect(text).not.toContain("secret-1");
  });

  it("a nested object names its own fields", async () => {
    const text = await ask("propose_action", {
      type: "http.request",
      payload: {},
      estimate: { amount_micros: "1", currency: "USD", amount: "1" },
      expires_at: "2027-01-01T00:00:00.000Z",
    });
    expect(text).toContain("takes: amount_micros, currency");
  });
});
