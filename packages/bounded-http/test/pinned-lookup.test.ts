// F13-1 (audit round 2): a connection error of a pinned address is an error of the call. Each call
// path is pinned to 3fff::1, in the documentation prefix of RFC 9637, so no packet leaves on any
// runner. The call must end as a failure of its own, and the process must see no uncaught error.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundedGet, boundedPostJson, boundedPostWebhook } from "../src/index.js";

const NOWHERE = [{ address: "3fff::1", family: 6 }];
const lookup = () => Promise.resolve(NOWHERE);

describe("a pinned address that cannot be reached at once (F13-1)", () => {
  let uncaught: unknown[];
  const seen = (e: unknown) => uncaught.push(e);
  beforeEach(() => {
    uncaught = [];
    process.on("uncaughtException", seen);
  });
  afterEach(() => {
    process.off("uncaughtException", seen);
  });
  // Long enough for the socket's `error` to be emitted, and for the process to see it if unhandled.
  const settle = () => new Promise((r) => setTimeout(r, 200));

  it("boundedGet fails the read, and nothing escapes", async () => {
    const r = await boundedGet(
      "https://shop.example/orders/1",
      {
        allowedHosts: new Set(["shop.example"]),
        devPrivateHosts: new Set(),
        timeoutMs: 2_000,
        lookup,
      },
      "application/json",
    );
    await settle();
    expect([r.kind, uncaught]).toEqual(["error", []]);
  });

  it("boundedPostJson fails the call, and nothing escapes", async () => {
    const r = await boundedPostJson(
      "https://vies.example/check",
      { allowedHosts: new Set(["vies.example"]), devPrivateHosts: new Set(), timeoutMs: 2_000, lookup }, // prettier-ignore
      JSON.stringify({ a: 1 }),
    );
    await settle();
    expect([r.kind, uncaught]).toEqual(["error", []]);
  });

  it("boundedPostWebhook ends as not sent, and nothing escapes", async () => {
    const r = await boundedPostWebhook(
      "https://hooks.example/in",
      { devPrivateHosts: new Set(), timeoutMs: 2_000, lookup },
      { id: "evt_1", timestamp: "1700000000", signature: "v1,AAAA" },
      "{}",
    );
    await settle();
    expect(uncaught).toEqual([]);
    expect(r.kind).not.toBe("delivered");
  });
});
