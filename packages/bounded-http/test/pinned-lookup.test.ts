// F13-1 (audit round 2): a connection error of a pinned address is an error of the call. The TCP
// handle's connect is stubbed to fail at once (ENETUNREACH), as a host with no route would, so the
// test is the same on every runner and no packet leaves. Each call must end as a failure of its
// own, and the process must see no uncaught error.
import { constants } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundedGet, boundedPostJson, boundedPostWebhook } from "../src/index.js";

const lookup = () => Promise.resolve([{ address: "3fff::1", family: 6 }]);
type Proto = Record<"connect" | "connect6", unknown>;
const tcp = (process as unknown as { binding(n: string): { TCP: { prototype: Proto } } }).binding(
  "tcp_wrap",
).TCP.prototype;
const real = { connect: tcp.connect, connect6: tcp.connect6 };

describe("a pinned address whose connect fails at once (F13-1)", () => {
  let uncaught: unknown[];
  const seen = (e: unknown) => uncaught.push(e);
  beforeEach(() => {
    uncaught = [];
    process.on("uncaughtException", seen);
    tcp.connect = tcp.connect6 = () => -constants.errno.ENETUNREACH;
  });
  afterEach(() => {
    Object.assign(tcp, real);
    process.off("uncaughtException", seen);
  });
  // Long enough for the socket's `error` to be emitted, and for the process to see it if unhandled.
  const settle = () => new Promise((r) => setTimeout(r, 200));

  it("boundedGet fails the read, and nothing escapes", async () => {
    const r = await boundedGet(
      "https://shop.example/orders/1",
      { allowedHosts: new Set(["shop.example"]), devPrivateHosts: new Set(), timeoutMs: 2_000, lookup }, // prettier-ignore
      "application/json",
    );
    await settle();
    expect([r.kind, "error" in r ? r.error : null, uncaught]).toEqual(["error", "transport", []]);
  });

  it("boundedPostJson fails the call, and nothing escapes", async () => {
    const r = await boundedPostJson(
      "https://vies.example/check",
      { allowedHosts: new Set(["vies.example"]), devPrivateHosts: new Set(), timeoutMs: 2_000, lookup }, // prettier-ignore
      JSON.stringify({ a: 1 }),
    );
    await settle();
    expect([r.kind, "error" in r ? r.error : null, uncaught]).toEqual(["error", "transport", []]);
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
    expect(r).toMatchObject({ kind: "error", requestSent: false });
  });
});
