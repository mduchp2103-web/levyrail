// F16-56: the limit on a provider's answer holds while it is read, not after it is all in memory.
import { expect, it, vi } from "vitest";
import { MAX_PROVIDER_ANSWER, OAuthError, providerJson, textUpTo } from "../src/index.js";

/** A body that never ends, 16 KiB at a time, and how much of it was asked for. */
function endless() {
  let pulled = 0;
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled += 16_384;
      if (pulled > 8 * 1024 * 1024) c.error(new Error("the whole body was read"));
      else c.enqueue(new Uint8Array(16_384).fill(0x20));
    },
    cancel,
  });
  return { stream, cancel, pulled: () => pulled };
}

it("stops at the limit and lets go of the connection", async () => {
  const body = endless();
  const text = await textUpTo(new Response(body.stream), 65_536);
  expect(text.length).toBeGreaterThan(65_536);
  expect(body.pulled()).toBeLessThan(200_000);
  expect(body.cancel).toHaveBeenCalledTimes(1);
});

it("a body within the limit is whole, whatever its pieces; an empty one is empty", async () => {
  const bytes = new TextEncoder().encode('{"name":"Zażółć"}');
  const pieces = new ReadableStream<Uint8Array>({
    start(c) {
      for (const b of bytes) c.enqueue(Uint8Array.of(b));
      c.close();
    },
  });
  expect(await textUpTo(new Response(pieces), 100)).toBe('{"name":"Zażółć"}');
  expect(await textUpTo(new Response(null, { status: 204 }), 100)).toBe("");
});

it("providerJson: too long is provider_unavailable, a refusal stays a refusal", async () => {
  const answer = (status: number) => () =>
    Promise.resolve({
      status,
      text: () => textUpTo(new Response(endless().stream), MAX_PROVIDER_ANSWER),
    });
  const code = (status: number) =>
    providerJson(answer(status), "https://a.example", { method: "GET", headers: {} }).catch(
      (e: unknown) => (e instanceof OAuthError ? e.code : e),
    );
  expect([await code(200), await code(400), await code(502)]).toEqual([
    "provider_unavailable",
    "oauth_failed",
    "provider_unavailable",
  ]);
});
