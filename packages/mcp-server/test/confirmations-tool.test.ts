// `get_confirmations` (ADR-034 §7, spec §6.6j): one receipt's list as the API gives it, with the
// sentence that a confirmation verifies nothing, and offered only by an API that serves the route.
// Two keys of two tenants: each asks for itself, over HTTP too.
import { createServer as httpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@levyrail/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asksAboutConfirmations, OFFER_RETRY_MS, OFFER_TTL_MS, remembered } from "../src/http.js";
import { createHttpHandler } from "../src/index.js";
import { CONFIRMATIONS_NOTE, confirmationsOffered, createServer } from "../src/server.js";

const [KEY_A, KEY_B] = ["A", "B"].map((c) => "lr_test_abcd1234_" + c.repeat(43)) as [
  string,
  string,
];
const ID = "01900000-0000-7000-8000-000000000001";
const LIST = {
  data: [
    { id: ID, receipt_id: ID, receipt_version: 1, as: "agency", withdraws: null, signatures: [] },
  ],
  state: [{ confirmation_id: ID, as: "agency", status: "active" }],
};

/** An API that serves the lists to tenant A's key and says so in its public document. */
let api: Server;
let baseUrl: string;
const doc = (...paths: string[]) => ({
  openapi: "3.1.0",
  paths: Object.fromEntries(paths.map((p) => [p, { get: {} }])),
});
const BOTH = ["/v1/actions/{id}/confirmations", "/v1/verifications/{id}/confirmations"];
const WITHOUT = { status: 200, body: JSON.stringify(doc("/v1/actions/{id}")) };
/** The answer of `GET /openapi.json`. */
let openapi = WITHOUT;
const seen: { url: string; key: string | undefined }[] = [];
beforeAll(async () => {
  api = httpServer((req, res) => {
    const key = req.headers.authorization?.replace("Bearer ", "");
    seen.push({ url: req.url ?? "", key });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, {
        ...(status === 302 ? { Location: "/elsewhere" } : {}),
        "Content-Type": status === 200 ? "application/json" : "application/problem+json",
      });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (req.url === "/openapi.json") send(openapi.status, openapi.body);
    else if (key === KEY_A) send(200, LIST);
    else send(404, { code: "not_found", status: 404, retryable: false });
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${String((api.address() as AddressInfo).port)}`;
});
afterAll(() => new Promise((r) => api.close(r)));
beforeEach(() => {
  openapi = { status: 200, body: JSON.stringify(doc(...BOTH)) };
  seen.length = 0;
});

interface Result {
  readonly isError?: boolean;
  readonly content: readonly { readonly text: string }[];
}
async function connect(apiKey: string, confirmations = true) {
  const server = createServer(createClient({ apiKey, baseUrl }), { apiKey, confirmations });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const call = async (c: Client, args: Record<string, unknown>) =>
  (await c.callTool({ name: "get_confirmations", arguments: args })) as unknown as Result;
const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);

describe("get_confirmations", () => {
  it.each([
    ["action_id", "actions"],
    ["verification_id", "verifications"],
  ])("with %s gives that receipt's list untouched, then what it does not mean", async (f, path) => {
    const r = await call(await connect(KEY_A), { [f]: ID });
    expect(r.isError).toBeUndefined();
    expect(r.content.map((c) => c.text)).toEqual([JSON.stringify(LIST), CONFIRMATIONS_NOTE]);
    expect(seen).toEqual([{ url: `/v1/${path}/${ID}/confirmations`, key: KEY_A }]);
  });

  it("says a confirmation is a person's statement and verifies nothing", () => {
    expect(CONFIRMATIONS_NOTE).toContain("a person's statement");
    expect(CONFIRMATIONS_NOTE).toContain("verifies nothing");
  });

  it("has the words of spec §6.6j for each side, and for an address changed since", () => {
    const link = "through a link sent to the address the agency registered for the client";
    for (const words of [
      '"Confirmed by the agency"',
      `"Confirmed ${link}"`,
      "whose `withdraws` is not null is a withdrawal",
      '"Withdrawn by the agency"',
      `"Withdrawn ${link}"`,
      '`address_changed_since_confirmation: true`, add "The address was changed after the confirmation."',
    ])
      expect(CONFIRMATIONS_NOTE).toContain(words);
  });

  it("the description says which side, never who", async () => {
    const tool = (await (await connect(KEY_A)).listTools()).tools.find(
      (t) => t.name === "get_confirmations",
    );
    expect(tool?.description).toContain("which side");
    expect(tool?.description).not.toMatch(/\bwho\b/i);
  });

  it("another tenant's key gets the API's 404, with no list and no key in it", async () => {
    const r = await call(await connect(KEY_B), { action_id: ID });
    expect(r.isError).toBe(true);
    expect(r.content).toHaveLength(1);
    expect(JSON.parse(r.content[0]?.text ?? "")).toMatchObject({ status: 404, code: "not_found" });
    expect(JSON.stringify(r)).not.toContain(KEY_B);
    expect(seen.map((s) => s.key)).toEqual([KEY_B]);
  });

  it("refuses both ids, neither, no UUID and a tenant field, and sends nothing", async () => {
    const c = await connect(KEY_A);
    for (const bad of [
      {},
      { action_id: ID, verification_id: ID },
      { action_id: "../x" },
      { action_id: ID, org_id: ID },
    ])
      expect((await call(c, bad)).isError, JSON.stringify(bad)).toBe(true);
    expect(seen).toEqual([]);
  });

  it("is listed only with the option, as a read, with both ids in its input", async () => {
    expect(await names(await connect(KEY_A, false))).not.toContain("get_confirmations");
    const { tools } = await (await connect(KEY_A)).listTools();
    const tool = tools.find((t) => t.name === "get_confirmations");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual([
      "action_id",
      "verification_id",
    ]);
    expect(tool?.inputSchema.additionalProperties).toBe(false);
  });
});

describe("whether the API serves the route", () => {
  it("yes when its public document names both lists, and no key is sent to ask", async () => {
    expect(await confirmationsOffered(baseUrl)).toBe(true);
    expect(await confirmationsOffered(`${baseUrl}/`)).toBe(true);
    const asked = { url: "/openapi.json", key: undefined };
    expect(seen).toEqual([asked, asked]);
  });

  it("no when one is missing or has no GET; not known on any other answer or none", async () => {
    for (const body of [
      WITHOUT.body,
      JSON.stringify(doc("/v1/actions/{id}/confirmations")),
      JSON.stringify({ paths: { [BOTH[0] ?? ""]: { get: {} }, [BOTH[1] ?? ""]: { post: {} } } }),
      "{}",
      "null",
    ]) {
      openapi = { status: 200, body };
      expect(await confirmationsOffered(baseUrl), body).toBe(false);
    }
    openapi = { status: 200, body: "<html>" };
    expect(await confirmationsOffered(baseUrl)).toBeNull();
    for (const status of [302, 404, 429, 503]) {
      openapi = { status, body: JSON.stringify(doc(...BOTH)) };
      expect(await confirmationsOffered(baseUrl), String(status)).toBeNull();
    }
    expect(seen.map((s) => s.url)).not.toContain("/elsewhere"); // a redirect is not followed
    expect(await confirmationsOffered("http://127.0.0.1:1")).toBeNull();
    const silent = httpServer(() => undefined);
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${String((silent.address() as AddressInfo).port)}`;
    expect(await confirmationsOffered(url, 50)).toBeNull();
    silent.closeAllConnections();
    silent.close();
  });

  it("a body that fails while it is dropped rejects nothing (it would stop the process)", async () => {
    const unhandled: unknown[] = [];
    const note = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", note);
    const realFetch = globalThis.fetch;
    const body = new ReadableStream({ cancel: () => Promise.reject(new Error("gone")) });
    globalThis.fetch = () => Promise.resolve(new Response(body, { status: 503 }));
    try {
      expect(await confirmationsOffered(baseUrl)).toBeNull();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
      process.off("unhandledRejection", note);
    }
  });

  it("a known yes stands while the next look fails, and falls on a definite no", async () => {
    const answers = [true, null, null, false];
    let at = 0;
    const offer = remembered(
      () => Promise.resolve(answers.shift() ?? null),
      () => at,
    );
    expect(await offer()).toBe(true);
    at = OFFER_TTL_MS;
    expect(await Promise.all([offer(), offer()])).toEqual([true, true]);
    at += OFFER_RETRY_MS;
    expect(await offer()).toBe(true);
    at += OFFER_RETRY_MS;
    expect(await offer()).toBe(false);
    expect(answers).toEqual([]);
  });

  it("a look that throws is a no, asked again after fifteen seconds", async () => {
    let [asked, at] = [0, 0];
    const offer = remembered(
      () => (++asked === 1 ? Promise.reject(new Error("down")) : Promise.resolve(true)),
      () => at,
    );
    expect(await offer()).toBe(false);
    at = OFFER_RETRY_MS;
    expect(await offer()).toBe(true);
  });

  it("is asked once per five minutes, and once for calls at the same time", async () => {
    let [asked, at] = [0, 0];
    const offer = remembered(
      () => Promise.resolve(++asked === 1),
      () => at,
    );
    expect(await Promise.all([offer(), offer()])).toEqual([true, true]);
    at = OFFER_TTL_MS - 1;
    expect(await offer()).toBe(true);
    at = OFFER_TTL_MS;
    expect(await offer()).toBe(false);
    expect(asked).toBe(2);
  });

  it("an answer that is not known is a no, asked again after fifteen seconds", async () => {
    let [asked, at] = [0, 0];
    const offer = remembered(
      () => Promise.resolve(++asked === 1 ? null : true),
      () => at,
    );
    expect(await Promise.all([offer(), offer()])).toEqual([false, false]);
    at = OFFER_RETRY_MS - 1;
    expect(await offer()).toBe(false);
    at = OFFER_RETRY_MS;
    expect(await offer()).toBe(true);
    expect(asked).toBe(2);
  });
});

describe("over HTTP", () => {
  const shell = () => createHttpHandler({ baseUrl, allowedOrigins: [], port: 0, verify: "off" });
  const rpc = async (key: string, method: string, params: object = {}, handle = shell()) => {
    const res = await handle(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    return JSON.stringify(await res.json());
  };

  it("lists the tool only while the API serves the route", async () => {
    expect(await rpc(KEY_A, "tools/list")).toContain("get_confirmations");
    openapi = WITHOUT;
    expect(await rpc(KEY_A, "tools/list")).not.toContain("get_confirmations");
  });

  it("each request of one process reads with its own key, after one look at the document", async () => {
    const one = shell();
    const params = { name: "get_confirmations", arguments: { action_id: ID } };
    expect(await rpc(KEY_A, "tools/call", params, one)).toContain("a person's statement");
    expect(await rpc(KEY_B, "tools/call", params, one)).toContain("not_found");
    expect(seen.map((s) => s.key)).toEqual([undefined, KEY_A, KEY_B]);
  });

  it("one process sees the route appear, on the handler's own clock", async () => {
    let at = Date.now();
    const one = createHttpHandler(
      { baseUrl, allowedOrigins: [], port: 0, verify: "off" },
      { now: () => at },
    );
    openapi = WITHOUT;
    expect(await rpc(KEY_A, "tools/list", {}, one)).not.toContain("get_confirmations");
    openapi = { status: 200, body: JSON.stringify(doc(...BOTH)) };
    expect(await rpc(KEY_A, "tools/list", {}, one)).not.toContain("get_confirmations");
    at += OFFER_TTL_MS;
    expect(await rpc(KEY_A, "tools/list", {}, one)).toContain("get_confirmations");
  });

  it("a call of another tool never waits for the document", async () => {
    await rpc(KEY_A, "tools/call", { name: "get_receipt", arguments: { action_id: ID } });
    expect(seen.map((s) => s.url)).toEqual([`/v1/actions/${ID}/receipt`]);
  });

  it("asks the API only for the list and for a call of this tool", () => {
    const callOf = (name: unknown) => ({ method: "tools/call", params: { name } });
    expect(asksAboutConfirmations({ method: "tools/list" })).toBe(true);
    expect(asksAboutConfirmations(callOf("get_confirmations"))).toBe(true);
    for (const no of [
      callOf("get_receipt"),
      callOf(1),
      { method: "tools/call" },
      { method: "initialize" },
      null,
      "tools/list",
    ])
      expect(asksAboutConfirmations(no), JSON.stringify(no)).toBe(false);
  });
});

describe("over stdio", () => {
  const tools = async () => {
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: "pnpm",
        args: ["exec", "tsx", "src/main.ts"],
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
          PATH: process.env.PATH ?? "",
          LEVYRAIL_API_URL: baseUrl,
          LEVYRAIL_API_KEY: KEY_A,
          LEVYRAIL_MCP_VERIFY: "off",
        },
        stderr: "pipe",
      }),
    );
    try {
      return await names(client);
    } finally {
      await client.close();
    }
  };
  it("the process offers the tool from an API that serves the route, and not from another", async () => {
    expect(await tools()).toContain("get_confirmations");
    openapi = WITHOUT;
    expect(await tools()).not.toContain("get_confirmations");
  }, 60_000);
});
