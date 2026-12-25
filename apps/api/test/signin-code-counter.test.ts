// ADR-005b §8, issue #2235: the API counts the sign-in codes it refused in the last hour and shows the
// number on GET /ready, in a header, for the probe. Same ring as the 5xx count (error-counter.test.ts),
// with sixty-one one-minute slots. No code, address, IP or tenant is stored. No tenant data is read:
// the database of this app never answers (two-tenant data: N/A).
import { describe, expect, it } from "vitest";
import {
  SIGNIN_CODE_HEADER,
  SIGNIN_CODE_SLOTS,
  SignInCodeCounter,
} from "../src/signin-code-counter.js";
import { ERRORS_HEADER } from "../src/error-counter.js";
import { type ApiDeps, createApp } from "../src/index.js";

const MIN = 60_000;

describe("the ring of minutes of the sign-in code count", () => {
  it("counts the current minute and the sixty before it, and forgets older ones", () => {
    let now = 5_000 * MIN + 7;
    const counter = new SignInCodeCounter(() => now);
    expect(SIGNIN_CODE_SLOTS).toBe(61);
    expect(counter.count()).toBe(0);
    counter.record();
    counter.record();
    now += 60 * MIN; // minute 5060: minute 5000 is the oldest still counted
    counter.record();
    expect(counter.count()).toBe(3);
    now += MIN; // minute 5061: minute 5000 left the window
    expect(counter.count()).toBe(1);
    now += 60 * MIN; // minute 5121: the last one left too
    expect(counter.count()).toBe(0);
  });

  it("always covers the hour between a wrong code and a probe that runs every five minutes", () => {
    for (const offset of [0, 1, 29_999, 59_999]) {
      const base = 9_000 * MIN + offset;
      let now = base;
      const c = new SignInCodeCounter(() => now);
      c.record();
      now = base + 60 * MIN; // exactly an hour later, at any second of the minute
      expect(c.count(), `offset ${String(offset)}`).toBe(1);
    }
  });

  it("a clock that steps back ignores the slots of the future until time catches up, and never throws", () => {
    let now = 7_000 * MIN;
    const c = new SignInCodeCounter(() => now);
    c.record();
    now -= 10 * MIN; // back ten minutes: the first record is now in the future
    expect(c.count()).toBe(0);
    c.record();
    expect(c.count()).toBe(1);
    now = 7_000 * MIN; // caught up: both are inside the hour
    expect(c.count()).toBe(2);
    now = -5 * MIN; // before the epoch: still a valid slot index
    c.record();
    expect(c.count()).toBe(1);
  });

  it("a slot reused by a later hour starts again from zero", () => {
    let now = 100 * MIN;
    const c = new SignInCodeCounter(() => now);
    for (let i = 0; i < 5; i++) c.record();
    now += 61 * MIN; // the same slot, a whole ring later
    c.record();
    expect(c.count()).toBe(1);
  });
});

const hanging: unknown = new Proxy(function hang() {}, {
  get: (_target, prop) => (prop === "then" ? () => undefined : hanging),
  apply: () => hanging,
});
const app = (over: Partial<ApiDeps> = {}) =>
  createApp({
    db: hanging,
    apiKey: { pepper: "p".repeat(32) },
    logger: { error: () => undefined },
    now: () => new Date(),
    timeoutMs: 60,
    readyTimeoutMs: 5,
    readyCacheMs: 0,
    ...over,
  } as unknown as ApiDeps);

describe("GET /ready carries the count of refused sign-in codes", () => {
  it("is 0 on a process that refused none, a whole number, next to the 5xx count", async () => {
    const res = await app().request("/ready");
    expect(res.headers.get(SIGNIN_CODE_HEADER)).toBe("0");
    expect(res.headers.get(ERRORS_HEADER)).toBe("0");
  });

  it("shows the count of the counter it is given, on the 503 answer too, and on no other route", async () => {
    const counter = new SignInCodeCounter();
    for (let i = 0; i < 3; i++) counter.record();
    const a = app({ signInCodeCounter: counter });
    const ready = await a.request("/ready");
    expect(ready.status).toBe(503); // the database never answers
    expect(ready.headers.get(SIGNIN_CODE_HEADER)).toBe("3");
    expect((await a.request("/health")).headers.get(SIGNIN_CODE_HEADER)).toBeNull();
    expect((await app().request("/ready")).headers.get(SIGNIN_CODE_HEADER)).toBe("0"); // each app its own
  });
});
