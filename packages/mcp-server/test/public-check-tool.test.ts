// ADR-038 §8 A1 (proposed): `check_public_page`, listed only when LEVYRAIL_MCP_PUBLIC_CHECK=on.
// It sends url and contains with the server's agent key and nothing else, says when the check is
// switched off, reads a check still reading a bounded number of times, and never passes on a salt
// or a secret, even if the API sent one. Two accounts: each call carries its own key only.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createServer, PUBLIC_CHECK_NOTE, PUBLIC_CHECK_OFF } from "../src/server.js";

const KEY_A = `lr_test_agent001_${"a".repeat(42)}A`;
const KEY_B = `lr_test_agent002_${"b".repeat(42)}A`;
const BASE = "https://api.levyrail.test";
const PID = "A".repeat(21) + "Q";
const ARGS = { url: "https://example.com/news/launch", contains: "We launched on 28 December" };
const SECRET = "A".repeat(42) + "w";
const result = (over: Record<string, unknown> = {}) => ({
  verification_id: "0194f0c2-7b1a-7cc0-8a3e-1f2d3c4b5a69",
  public_id: PID,
  state: "done",
  verdict: "VERIFIED",
  code: null,
  retention_until: "2027-03-28T04:00:00Z",
  page_url: `https://levyrail.example.org/c/${PID}`,
  ...over,
});

interface Sent {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}
function fakeApi(answers: { status: number; body?: unknown }[]) {
  const sent: Sent[] = [];
  const fetch = (input: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({
      method: init?.method ?? "GET",
      url: input.toString(),
      auth: headers.get("authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    const a = answers.shift() ?? { status: 500 };
    return Promise.resolve(
      new Response(a.body === undefined ? null : JSON.stringify(a.body), {
        status: a.status,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return { fetch: fetch as typeof globalThis.fetch, sent };
}

async function connect(key: string, publicCheck?: { fetch: typeof globalThis.fetch }) {
  const sdk = createClient({ apiKey: key, baseUrl: "http://127.0.0.1:1" });
  const server = createServer(sdk, {
    apiKey: key,
    ...(publicCheck === undefined
      ? {}
      : { publicCheck: { baseUrl: BASE, pollMs: 1, ...publicCheck } }),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
interface Result {
  readonly isError?: boolean;
  readonly content: readonly { readonly text: string }[];
}
const check = async (c: Client, args: Record<string, unknown> = ARGS) =>
  (await c.callTool({ name: "check_public_page", arguments: args })) as unknown as Result;
const first = (r: Result) => JSON.parse(r.content[0]?.text ?? "") as Record<string, unknown>;
const all = (r: Result) => r.content.map((t) => t.text).join("\n");

describe("check_public_page: offered", () => {
  it("is listed only when the server turns it on", async () => {
    const off = await (await connect(KEY_A)).listTools();
    expect(off.tools.map((t) => t.name)).not.toContain("check_public_page");
    const on = await (await connect(KEY_A, fakeApi([]))).listTools();
    const tool = on.tools.find((t) => t.name === "check_public_page");
    expect(tool?.description).toContain("90 days");
  });

  it.each([
    [undefined, false],
    ["", false],
    ["ON", false],
    ["1", false],
    ["on", true],
  ])("LEVYRAIL_MCP_PUBLIC_CHECK=%j turns it on: %s", (v, on) => {
    const env = { LEVYRAIL_API_URL: BASE, LEVYRAIL_API_KEY: KEY_A };
    const config = loadConfig(v === undefined ? env : { ...env, LEVYRAIL_MCP_PUBLIC_CHECK: v });
    expect(config.publicCheck === true).toBe(on);
  });
});

describe("check_public_page: the call", () => {
  it("says the check is switched off on a 404, and calls nothing else", async () => {
    const api = fakeApi([{ status: 404, body: { code: "not_found" } }]);
    const r = await check(await connect(KEY_A, api));
    expect(r.isError).toBe(true);
    expect(all(r)).toContain(PUBLIC_CHECK_OFF);
    expect(PUBLIC_CHECK_OFF).toContain("the public page check is switched off");
    expect(api.sent).toHaveLength(1);
  });

  it("gives a VERIFIED answer with its page, and the line on 90 days", async () => {
    const api = fakeApi([{ status: 201, body: result() }]);
    const r = await check(await connect(KEY_A, api));
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content[0]?.text ?? "")).toEqual(result());
    expect(r.content[1]?.text).toBe(PUBLIC_CHECK_NOTE);
    expect(PUBLIC_CHECK_NOTE).toContain("90 days");
    expect(api.sent[0]).toEqual({
      method: "POST",
      url: `${BASE}/v1/public-checks`,
      auth: `Bearer ${KEY_A}`,
      body: ARGS,
    });
  });

  it("reads a check still reading until it is done, a bounded number of times", async () => {
    const reading = result({ state: "reading", verdict: null, page_url: null });
    const api = fakeApi([
      { status: 202, body: reading },
      { status: 200, body: reading },
      { status: 200, body: result() },
    ]);
    const r = await check(await connect(KEY_A, api));
    expect(first(r).verdict).toBe("VERIFIED");
    expect(api.sent.slice(1).map((s) => [s.method, s.url, s.body])).toEqual([
      ["GET", `${BASE}/v1/public-checks/${PID}`, null],
      ["GET", `${BASE}/v1/public-checks/${PID}`, null],
    ]);
    const slow = fakeApi(Array.from({ length: 10 }, () => ({ status: 200, body: reading })));
    const s = await check(await connect(KEY_A, slow));
    expect(slow.sent.length).toBeLessThanOrEqual(4);
    expect(first(s).state).toBe("reading");
  });

  it("keeps two accounts apart: its own key, no account in the body", async () => {
    const a = fakeApi([{ status: 201, body: result() }]);
    const b = fakeApi([{ status: 201, body: result() }]);
    await check(await connect(KEY_A, a));
    await check(await connect(KEY_B, b));
    expect(a.sent.map((s) => s.auth)).toEqual([`Bearer ${KEY_A}`]);
    expect(b.sent.map((s) => s.auth)).toEqual([`Bearer ${KEY_B}`]);
    for (const s of [...a.sent, ...b.sent])
      expect(Object.keys(s.body as object).sort()).toEqual(["contains", "url"]);
  });

  it("never passes on a salt, a secret or the key, even if the API sends them", async () => {
    const api = fakeApi([
      { status: 201, body: { ...result(), salt: SECRET, check_secret: SECRET, key: KEY_A } },
    ]);
    const text = all(await check(await connect(KEY_A, api)));
    expect(text).not.toMatch(/secret|salt/i);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(KEY_A);
  });

  it("refuses extra fields before it calls anything", async () => {
    const api = fakeApi([]);
    const r = await check(await connect(KEY_A, api), { ...ARGS, turnstile_token: "t" });
    expect(r.isError).toBe(true);
    expect(api.sent).toHaveLength(0);
  });
});
