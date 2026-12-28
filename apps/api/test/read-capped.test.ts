// C14-R7-1: a body is read into one buffer; its pieces are not kept. Shown with a sender that writes every
// piece into the same byte: a reader that keeps the pieces ends with the last one repeated, one that copies
// each as it arrives has the body. No database.
import { signSlackBody } from "@levyrail/notify";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { readBounded } from "../src/routes/actions.js";
import { PEPPER } from "./actions-harness.js";

/** `text` one byte at a time, each in the same byte of memory. `cancelled` tells how it ended. */
function dripped(text: string, headers: Record<string, string> = {}, path = "/") {
  const bytes = new TextEncoder().encode(text);
  const one = new Uint8Array(1);
  const seen = { sent: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        const next = bytes[seen.sent];
        if (next === undefined) {
          c.close();
          return;
        }
        one[0] = next;
        seen.sent += 1;
        c.enqueue(one);
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const init = { method: "POST", headers, body, duplex: "half" } as RequestInit;
  return { req: new Request(`http://api.test${path}`, init), seen };
}

describe("the body of a request is one buffer, not its pieces (C14-R7-1)", () => {
  it("reads it whole across every growth of the buffer, up to the limit itself", async () => {
    for (const length of [1, 1_023, 1_024, 1_025, 5_000]) {
      const text = Array.from({ length }, (_, i) => String(i % 10)).join("");
      expect(await readBounded(dripped(text).req, 5_000)).toBe(text);
    }
    expect(await readBounded(dripped("žluťoučký 🐎").req, 100)).toBe("žluťoučký 🐎");
    expect(await readBounded(dripped("").req, 100)).toBe("");
  });

  it("stops at the first byte over the limit and cancels the rest", async () => {
    const { req, seen } = dripped("x".repeat(5_000));
    expect(await readBounded(req, 1_500)).toBeNull();
    expect(seen).toEqual({ sent: 1_501, cancelled: true });
  });

  it("the Slack route, whose signature is over the bytes, reads the same way", async () => {
    const secret = "8f742231b10e8888abcd99yyyzzz85a5";
    const app = createApp({
      db: {} as never,
      apiKey: { pepper: PEPPER },
      chat: { codeKey: new Uint8Array(32).fill(5) },
      slack: { signingSecret: secret },
    });
    const text = JSON.stringify({ type: "url_verification", challenge: "abc123" });
    const at = String(Math.floor(Date.now() / 1000));
    const headers = {
      "Content-Type": "application/json",
      "X-Slack-Request-Timestamp": at,
      "X-Slack-Signature": signSlackBody(secret, at, text),
    };
    const r = await app.request(dripped(text, headers, "/internal/chat/slack").req);
    expect([r.status, await r.json()]).toEqual([200, { challenge: "abc123" }]);
  });
});
