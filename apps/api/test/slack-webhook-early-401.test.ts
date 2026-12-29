// W2-3 (round 2, ops #2): the Slack route answered an unsigned request only after reading its whole
// body, so a request that announced a body and never sent it held a socket for the whole request
// budget and, WITHOUT the ceiling on requests in flight, ended as a 503 in the error count. (With the
// ceiling, as in production, the limiter already refuses a stalled body with a 400 after 2 s and
// holds no slot; this change adds the instant 401 on the route itself and the body deadline for a
// deployment or a test with no ceiling.) Now: no well-formed signature headers → 401 at once, without reading; well-formed headers
// and a body that does not arrive within the body deadline → 401, not a 503. No database, no tenant
// data: these requests never reach a handler.
import { describe, expect, it } from "vitest";
import { ErrorCounter } from "../src/error-counter.js";
import { signSlackBody } from "@levyrail/notify";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const SIGN = "8f742231b10e8888abcd99yyyzzz85a5";
const PATH = "/internal/chat/slack";
const stalled = () => {
  let pulled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        pulled = true;
        return new Promise(() => undefined); // never sends a byte, never ends
      },
    },
    { highWaterMark: 0 }, // nothing is pulled until something reads
  );
  return { body, wasRead: () => pulled };
};
const nowSec = () => String(Math.floor(Date.now() / 1000));
const build = (errors?: ErrorCounter) =>
  createApp({
    db: {} as never,
    apiKey: { pepper: PEPPER },
    chat: { codeKey: new Uint8Array(32).fill(5) },
    slack: { signingSecret: SIGN, bodyDeadlineMs: 300 },
    timeoutMs: 2_500,
    ...(errors === undefined ? {} : { errorCounter: errors }),
  });
const send = (a: ReturnType<typeof build>, headers: Record<string, string>) => {
  const s = stalled();
  const started = Date.now();
  const r = a.request(PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": "99999999", ...headers },
    body: s.body,
    duplex: "half",
  } as RequestInit);
  return { r, s, took: async () => (await r, Date.now() - started) };
};

describe("Slack webhook: a request that cannot be signed is not waited for (W2-3)", () => {
  it.each([
    ["no signature headers", {}],
    [
      "a timestamp that is not a number",
      { "X-Slack-Request-Timestamp": "soon", "X-Slack-Signature": `v0=${"a".repeat(64)}` },
    ],
    [
      "a stale timestamp",
      { "X-Slack-Request-Timestamp": "1000", "X-Slack-Signature": `v0=${"a".repeat(64)}` },
    ],
    [
      "a signature of the wrong shape",
      { "X-Slack-Request-Timestamp": nowSec(), "X-Slack-Signature": "v0=abc" },
    ],
  ])("%s: 401 at once, the body is not read", async (_name, headers) => {
    const { r, s } = send(build(), headers);
    expect((await r).status).toBe(401);
    expect(s.wasRead()).toBe(false);
  });

  it("well-formed headers and a body that never comes: 401 after the body deadline, not a 503", async () => {
    const errors = new ErrorCounter();
    const { r, took } = send(build(errors), {
      "X-Slack-Request-Timestamp": nowSec(),
      "X-Slack-Signature": `v0=${"a".repeat(64)}`,
    });
    expect((await r).status).toBe(401);
    const t = await took();
    expect(t).toBeGreaterThanOrEqual(250);
    expect(errors.count()).toBe(0);
  });

  it("a signed body that arrives slowly, inside the deadline and at the edge of the window, is answered", async () => {
    const at = 1_800_000_000;
    const text = JSON.stringify({ type: "url_verification", challenge: "abc123" });
    const a = createApp({
      db: {} as never,
      apiKey: { pepper: PEPPER },
      chat: { codeKey: new Uint8Array(32).fill(5) },
      slack: { signingSecret: SIGN, bodyDeadlineMs: 4_000 },
      now: () => new Date(at * 1000),
    });
    for (const ts of [String(at - 300), String(at + 300)]) {
      const bytes = new TextEncoder().encode(text);
      const body = new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(bytes.slice(0, 10));
          await new Promise((r) => setTimeout(r, 100));
          c.enqueue(bytes.slice(10));
          c.close();
        },
      });
      const r = await a.request(PATH, {
        method: "POST",
        headers: {
          "X-Slack-Request-Timestamp": ts,
          "X-Slack-Signature": signSlackBody(SIGN, ts, text),
        },
        body,
        duplex: "half",
      } as RequestInit);
      expect(r.status).toBe(200);
    }
  });

  it("with the in-flight ceiling on (as in production) a stalled body still ends as 4xx, never a 503", async () => {
    const errors = new ErrorCounter();
    const a = createApp({
      db: {} as never,
      apiKey: { pepper: PEPPER },
      chat: { codeKey: new Uint8Array(32).fill(5) },
      slack: { signingSecret: SIGN, bodyDeadlineMs: 300 },
      timeoutMs: 2_500,
      maxInFlight: 200,
      errorCounter: errors,
    });
    const s = stalled();
    const r = await a.request(PATH, {
      method: "POST",
      headers: { "Content-Length": "200" },
      body: s.body,
      duplex: "half",
    } as RequestInit);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(errors.count()).toBe(0);
  });
});
