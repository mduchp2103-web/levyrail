// ADR-028 §2.5a: the poster hands the bounded sender the three `webhook-*` values and the body as
// they were signed, the URL of the endpoint, and the worker's own options, and returns its answer
// untouched. The network package is replaced; nothing here opens a socket.
import { expect, it, vi } from "vitest";

const post = vi.fn();
vi.mock("@levyrail/bounded-http", () => ({ boundedPostWebhook: post }));

const { webhookPoster } = await import("../src/webhook-send.js");

it("passes the signed headers and the body through, and returns the answer as it is", async () => {
  const opts = { devPrivateHosts: new Set<string>() };
  post.mockResolvedValue({ kind: "response", status: 204, requestSent: true, retryAfter: null });
  const out = await webhookPoster(opts)({
    url: "https://a.example/h",
    headers: {
      "webhook-id": "evt_1",
      "webhook-timestamp": "1799999999",
      "webhook-signature": "v1,AAAA",
    },
    body: '{"id":"evt_1"}',
  });
  expect(post).toHaveBeenCalledWith(
    "https://a.example/h",
    opts,
    { id: "evt_1", timestamp: "1799999999", signature: "v1,AAAA" },
    '{"id":"evt_1"}',
  );
  expect(out).toEqual({ kind: "response", status: 204, requestSent: true, retryAfter: null });
});

it("a header that is missing is passed empty, so the bounded sender refuses it before any request", async () => {
  post.mockClear();
  post.mockRejectedValue(new Error("invalid_webhook_header"));
  await expect(
    webhookPoster({ devPrivateHosts: new Set() })({
      url: "https://b.example/h",
      headers: {},
      body: "{}",
    }),
  ).rejects.toThrow("invalid_webhook_header");
  expect(post.mock.calls[0]?.[2]).toEqual({ id: "", timestamp: "", signature: "" });
});

it("an error result keeps what the bounded sender said about whether the request left", async () => {
  for (const requestSent of [true, false]) {
    post.mockResolvedValue({ kind: "error", error: "timeout", requestSent });
    const out = await webhookPoster({ devPrivateHosts: new Set() })({
      url: "https://a.example/h",
      headers: { "webhook-id": "e", "webhook-timestamp": "1", "webhook-signature": "v1,AA" },
      body: "{}",
    });
    expect(out).toEqual({ kind: "error", error: "timeout", requestSent });
  }
});
