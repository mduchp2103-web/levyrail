// W2-3 (round 2, ops #2): the Slack route answered an unsigned request only after reading its whole
// body, so a request that announced a body and never sent it held a socket (and, with the ceiling
// on requests in flight, a slot) for the whole request budget, and ended as a 503 in the error
// count. Now: no well-formed signature headers → 401 at once, without reading; well-formed headers
// and a body that does not arrive within the body deadline → 401, not a 503. No database, no tenant
// data: these requests never reach a handler.
import { describe, expect, it } from "vitest";
import { ErrorCounter } from "../src/error-counter.js";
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
    timeoutMs: 5_000,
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
    const { r, s, took } = send(build(), headers);
    expect((await r).status).toBe(401);
    expect(await took()).toBeLessThan(1_000);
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
    expect(t).toBeLessThan(2_000);
    expect(errors.count()).toBe(0);
  });
});
