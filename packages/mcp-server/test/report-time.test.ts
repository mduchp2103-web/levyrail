// `report_result` makes two calls of the API in one tool call: the whole tool call still ends before
// an MCP client gives up on it (docs/integrations/mcp-server.md, "The fourth tool", rule 9).
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CALL_LIMITS,
  REPORT_START_LIMIT_MS,
  createServer,
  loadConfig,
  worstCaseMs,
} from "../src/index.js";

const ID = "01900000-0000-7000-8000-00000000000a";
const TOKEN = "lr_exec_" + "t".repeat(43);
const KEYS = ["1", "2"].map((n) => `lr_test_agent00${n}_` + "A".repeat(43));

/** The real clock: the requests are real, so each step of the fake one leaves them time to arrive. */
const realTimeout = globalThis.setTimeout;

let api: Server;
let baseUrl: string;
/** How long the API takes for the answer of each token call, in order; `null` is never. */
let tokenDelays: (number | null)[];
/** The same for the report. */
let reportDelays: (number | null)[];
const seen: { path: string; auth: string; key: string }[] = [];

beforeAll(async () => {
  api = createHttpServer((req, res) => {
    const path = req.url ?? "";
    seen.push({
      path: path.split("/").at(-1) ?? "",
      auth: req.headers.authorization ?? "",
      key: String(req.headers["idempotency-key"]),
    });
    const isToken = path.endsWith("/execution-token");
    const delay = (isToken ? tokenDelays : reportDelays).shift();
    if (delay === null || delay === undefined) return;
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          isToken ? { execution_token: TOKEN } : { action_id: ID, execution_status: "SUCCEEDED" },
        ),
      );
    }, delay);
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${String((api.address() as AddressInfo).port)}`;
});
afterAll(async () => {
  api.closeAllConnections();
  await new Promise((r) => api.close(r));
});
beforeEach(() => {
  seen.length = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** One `report_result` through a real MCP client with its default timeout, and how long it took. */
async function report(apiKey = KEYS[0] ?? "") {
  const { client } = loadConfig({ LEVYRAIL_API_URL: baseUrl, LEVYRAIL_API_KEY: apiKey });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([createServer(client, { apiKey }).connect(a), mcp.connect(b)]);
  const start = Date.now();
  let settled: { isError?: boolean; content: { text: string }[] } | Error | undefined;
  mcp.callTool({ name: "report_result", arguments: { action_id: ID, outcome: "succeeded" } }).then(
    (r) => (settled = r as unknown as { isError?: boolean; content: { text: string }[] }),
    (e: unknown) => (settled = e as Error),
  );
  while (settled === undefined) {
    await new Promise((r) => realTimeout(r, 5));
    await vi.advanceTimersByTimeAsync(250);
  }
  if (settled instanceof Error) throw settled;
  return { ...settled, elapsed: Date.now() - start };
}
const paths = () => seen.map((s) => s.path);

describe("report_result ends before the MCP client's request timeout", () => {
  it("the latest start of the report leaves room for the whole report", () => {
    expect(REPORT_START_LIMIT_MS + worstCaseMs(CALL_LIMITS)).toBeLessThanOrEqual(
      DEFAULT_REQUEST_TIMEOUT_MSEC - 5_000,
    );
    // one timed-out attempt for the permission alone does not stop the report
    expect(REPORT_START_LIMIT_MS).toBeGreaterThan(CALL_LIMITS.timeoutMs);
  });

  it.each(KEYS)("a permission that came late: the report is not sent, and says so", async (key) => {
    tokenDelays = [null, 10_000];
    reportDelays = [null, null];
    const r = await report(key);
    expect(r.elapsed).toBeLessThan(DEFAULT_REQUEST_TIMEOUT_MSEC);
    expect(paths()).toEqual(["execution-token", "execution-token"]);
    expect(seen.every((s) => s.auth === `Bearer ${key}`)).toBe(true);
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0]?.text ?? "")).toEqual({
      code: "report_not_sent",
      status: null,
      retryable: true,
      outcome_unknown: false,
      attempts: 0,
      idempotency_key: `mcp-result-${ID}`,
      step: "report",
    });
    expect(r.content[1]?.text).toContain("This call sent no report");
    expect(r.content[1]?.text).toContain("Repeat the same call with the same input");
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it("the same call again sends the report, under the same two keys", async () => {
    tokenDelays = [null, 10_000, 0];
    reportDelays = [0];
    await report();
    const again = await report();
    expect(again.isError).toBeFalsy();
    expect(paths()).toEqual(["execution-token", "execution-token", "execution-token", "result"]);
    expect(new Set(seen.map((s) => s.key)).size).toBe(2);
  });

  it("after a report whose outcome is unknown, it never says that nothing was recorded", async () => {
    tokenDelays = [0, null, 10_000];
    reportDelays = [null, null];
    const first = await report();
    expect(JSON.parse(first.content[0]?.text ?? "")).toMatchObject({ outcome_unknown: true });
    const second = await report();
    expect(JSON.parse(second.content[0]?.text ?? "")).toMatchObject({ code: "report_not_sent" });
    expect(second.content[1]?.text).toContain("A report of an earlier call may have been stored.");
    expect(JSON.stringify(second)).not.toMatch(/no result was recorded|nothing was recorded/i);
  });

  it("a slow permission within the limit, then a report that hangs: the outcome is unknown, in time", async () => {
    tokenDelays = [null, 1_000];
    reportDelays = [null, null];
    const r = await report();
    expect(r.elapsed).toBeLessThan(DEFAULT_REQUEST_TIMEOUT_MSEC);
    expect(paths()).toEqual(["execution-token", "execution-token", "result", "result"]);
    expect(JSON.parse(r.content[0]?.text ?? "")).toMatchObject({
      code: "timeout",
      outcome_unknown: true,
      step: "report",
    });
  });
});
