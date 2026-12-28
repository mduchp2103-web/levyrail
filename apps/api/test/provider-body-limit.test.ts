// F16-56: the API's own calls to Turnstile and to the connection providers stop reading at the limit.
import { afterEach, expect, it, vi } from "vitest";
import { turnstileHumanCheck } from "../src/auth/human-check.js";
import { boundedConnectFetch } from "../src/routes/connect-providers.js";

afterEach(() => vi.unstubAllGlobals());

function endless(first = "") {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(first));
    },
    pull(c) {
      pulled += 16_384;
      if (pulled > 8 * 1024 * 1024) c.error(new Error("the whole body was read"));
      else c.enqueue(new Uint8Array(16_384).fill(0x20));
    },
  });
  return { res: new Response(stream), pulled: () => pulled };
}

it("Turnstile: an answer that does not end is no pass, and little of it is read", async () => {
  const yes = JSON.stringify({ success: true, hostname: "app.example.test", action: "magic_link" });
  const check = (res: Response) =>
    turnstileHumanCheck({
      secret: "s",
      hostname: "app.example.test",
      fetch: () => Promise.resolve(res),
    }).verify("token", "192.0.2.1");
  expect(await check(new Response(yes))).toBe(true);
  const long = endless(yes);
  expect(await check(long.res)).toBe(false);
  expect(long.pulled()).toBeLessThan(200_000);
});

it("a connection provider", async () => {
  const long = endless();
  vi.stubGlobal("fetch", () => Promise.resolve(long.res));
  const res = await boundedConnectFetch("https://a.example", { method: "GET", headers: {} });
  expect((await res.text()).length).toBeGreaterThan(65_536);
  expect(long.pulled()).toBeLessThan(200_000);
});
