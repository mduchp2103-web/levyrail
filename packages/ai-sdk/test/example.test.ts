// The example of ADR-033 §2.6, as a developer runs it: a script against the contract mock, a fake
// Notion and the AI SDK's mock model. No key, and no network beyond this machine.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LevyrailGateError } from "@levyrail/sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { fakeNotion } from "../examples/fakes.js";
import { makePage, notionClient } from "../examples/notion-page.js";
import { mockModel, use } from "./helpers.js";

const PARENT = "59833787-2cf9-4fdf-8782-e53db20768a5";
let mock: MockLevyrail;
let baseUrl: string;
beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterAll(() => mock.stop());

/** Runs the script with only these variables: none of the shell's own keys can reach it. */
const script = (env: Record<string, string>, ...args: string[]) =>
  new Promise<{ code: unknown; out: string }>((done) => {
    execFile(
      process.execPath,
      ["--import", "tsx", "packages/ai-sdk/examples/notion-page.ts", ...args],
      {
        cwd: fileURLToPath(new URL("../../..", import.meta.url)),
        timeout: 50_000,
        env: { PATH: process.env["PATH"], ...env },
      },
      (error, stdout, stderr) => {
        done({ code: error === null ? 0 : error.code, out: stdout + stderr });
      },
    );
  });

it.each([
  ["a verified page passes, and the output says that the mock is no evidence", 1, [], 0],
  ["a page that does not match fails the gate, whatever the model says", 2, ["--wrong-title"], 1],
])(
  "%s",
  async (_name, agent, args, exit) => {
    const key = mockKey("agent", agent);
    const env = { LEVYRAIL_BASE_URL: baseUrl, LEVYRAIL_API_KEY: key };
    const { code, out } = await script(env, ...args);
    expect(out).toMatch(
      exit === 0
        ? /^The mock answered VERIFIED \(verification [0-9a-f-]{36}\)\. It read nothing, so this is no evidence\.\n$/
        : /^Not done: the gate did not pass \(0 verified\): create_notion_page: MISMATCH\.\n$/,
    );
    expect(out).not.toContain(key);
    expect(code).toBe(exit);
  },
  60_000,
);

it.each([{}, { LEVYRAIL_BASE_URL: "" }])(
  "without LEVYRAIL_BASE_URL it is the real run: no fake Notion stands in for a missing token (%o)",
  async (env) => {
    const { code, out } = await script({ ...env, LEVYRAIL_API_KEY: mockKey("agent", 1) });
    expect(out).toContain("Set NOTION_TOKEN");
    expect(code).toBe(1);
  },
  60_000,
);

it.each(["https://api.levyrail.com/v1", "http://example.com", "https://staging.example.com"])(
  "stops before any call at %s, and says why",
  async (LEVYRAIL_BASE_URL) => {
    const key = mockKey("agent", 1);
    const { code, out } = await script({ LEVYRAIL_BASE_URL, LEVYRAIL_API_KEY: key });
    expect(out).toBe("LEVYRAIL_BASE_URL is the mock's address on this machine, or unset\n");
    expect(code).toBe(1);
  },
  60_000,
);

it("a model that says it is done without a call does not pass", async () => {
  const fake = fakeNotion();
  const run = makePage({
    apiKey: mockKey("agent", 1),
    baseUrl,
    title: "A",
    model: mockModel([]),
    notion: notionClient("fixture-token", PARENT, fake.fetch),
  });
  await expect(run).rejects.toBeInstanceOf(LevyrailGateError);
  expect(fake.requests).toHaveLength(0);
});

it("a create with no answer is sent once, even when the model tries again with another title", async () => {
  let sent = 0;
  const lost = () => {
    sent += 1;
    return Promise.reject(new Error("the connection was lost"));
  };
  const run = makePage({
    apiKey: mockKey("agent", 1),
    baseUrl,
    title: "A",
    model: mockModel([
      [use("create_notion_page", { title: "A" }, "c1")],
      [use("create_notion_page", { title: "B" }, "c2")],
    ]),
    notion: notionClient("fixture-token", PARENT, lost),
  });
  await expect(run).rejects.toBeInstanceOf(LevyrailGateError);
  expect(sent).toBe(1);
});

it("a create that Notion refuses fails the gate, after one request", async () => {
  let sent = 0;
  const refused = () => {
    sent += 1;
    return Promise.resolve(Response.json({ object: "error" }, { status: 401 }));
  };
  const run = makePage({
    apiKey: mockKey("agent", 1),
    baseUrl,
    title: "A",
    model: mockModel([[use("create_notion_page", { title: "A" }, "c1")]]),
    notion: notionClient("fixture-token", PARENT, refused),
  });
  await expect(run).rejects.toThrow("tool_failed");
  expect(sent).toBe(1);
});

it("the page goes to Notion's own API, under the parent of your configuration", async () => {
  const fake = fakeNotion();
  const page = await notionClient("fixture-token", PARENT, fake.fetch).create("Launch notes");
  expect(fake.requests).toHaveLength(1);
  const { url, init } = fake.requests[0] ?? {};
  expect(url).toBe("https://api.notion.com/v1/pages");
  expect(init).toMatchObject({ method: "POST", redirect: "error" });
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-token");
  expect(JSON.parse(init?.body as string)).toEqual({
    parent: { page_id: PARENT },
    properties: { title: { title: [{ text: { content: "Launch notes" } }] } },
  });
  expect(page.id).toMatch(/^[0-9a-f-]{36}$/);
});
