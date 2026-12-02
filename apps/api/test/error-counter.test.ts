// Issue #302, deploy-spec §6 (alert "5xx"): the API counts its own server errors of the last five
// minutes and shows the number on GET /ready, in a header, for the probe. No path, tenant or
// request is stored. No tenant data is read here: the database of these apps never answers
// (two-tenant data: N/A).
import { describe, expect, it } from "vitest";
import { type ApiDeps, createApp } from "../src/index.js";
import { ERRORS_HEADER, ERROR_SLOTS, ErrorCounter } from "../src/error-counter.js";

const MIN = 60_000;

describe("the ring of minutes", () => {
  it("counts the current minute and the five before it, and forgets older ones", () => {
    let now = 1_000 * MIN + 5;
    const counter = new ErrorCounter(() => now);
    expect(ERROR_SLOTS).toBe(6);
    expect(counter.count()).toBe(0);
    counter.record();
    counter.record();
    now += MIN; // minute 1001
    counter.record();
    expect(counter.count()).toBe(3);
    now += 4 * MIN; // minute 1005: minute 1000 is the oldest still counted
    expect(counter.count()).toBe(3);
    now += MIN; // minute 1006: minute 1000 left the window
    expect(counter.count()).toBe(1);
    now += MIN; // minute 1007
    expect(counter.count()).toBe(0);
  });

  it("always covers the five minutes between two runs of the probe, wherever in a minute they fall", () => {
    // an error one millisecond after a run, read by the next run five minutes later
    for (const offset of [0, 1, 30_000, 59_999]) {
      let now = 4_000 * MIN + offset;
      const counter = new ErrorCounter(() => now);
      now += 1;
      counter.record();
      now += 5 * MIN - 1;
      expect([offset, counter.count()]).toEqual([offset, 1]);
    }
  });

  it("reuses a slot for a new minute without keeping the old number", () => {
    let now = 2_000 * MIN;
    const counter = new ErrorCounter(() => now);
    for (let i = 0; i < 7; i++) counter.record();
    now += 6 * MIN; // the same slot, six minutes later
    counter.record();
    expect(counter.count()).toBe(1);
    now += 60 * MIN; // a long silence: every slot is stale, none is counted
    expect(counter.count()).toBe(0);
  });

  it("a clock that steps back does not count minutes that are in its future", () => {
    let now = 3_000 * MIN;
    const counter = new ErrorCounter(() => now);
    counter.record();
    now -= 10 * MIN;
    expect(counter.count()).toBe(0);
    counter.record();
    expect(counter.count()).toBe(1);
  });
});

/** A database handle on which every call, chained or awaited, never settles. */
const hanging: unknown = new Proxy(function hang() {}, {
  get: (_target, prop) => (prop === "then" ? () => undefined : hanging),
  apply: () => hanging,
});
const broken: unknown = new Proxy(function fail() {}, {
  get: () => {
    throw new Error("database canary-77");
  },
  apply: () => {
    throw new Error("database canary-77");
  },
});
const KEY = { Authorization: `Bearer lr_test_aaaaaaaa_${"a".repeat(43)}` };
const app = (db: unknown, over: Partial<ApiDeps> = {}) =>
  createApp({
    db,
    apiKey: { pepper: "p".repeat(32) },
    logger: { error: () => undefined },
    now: () => new Date(),
    timeoutMs: 60,
    // well under the request budget, so /ready gives its own answer and not the timeout's
    readyTimeoutMs: 5,
    readyCacheMs: 0,
    ...over,
  } as unknown as ApiDeps);
const errors = async (a: ReturnType<typeof app>) => {
  const res = await a.request("/ready");
  return res.headers.get(ERRORS_HEADER);
};

describe("GET /ready carries the count of server errors", () => {
  it("is 0 on a process that answered none, and is a plain whole number", async () => {
    const a = app(hanging);
    expect(await errors(a)).toBe("0");
  });

  it("counts a request that ran out of time (503) and an unhandled error (500)", async () => {
    const slow = app(hanging);
    expect((await slow.request("/v1/actions", { method: "POST", headers: KEY })).status).toBe(503);
    expect((await slow.request("/v1/usage", { headers: KEY })).status).toBe(503);
    expect(await errors(slow)).toBe("2");

    const failing = app(broken);
    const res = await failing.request("/v1/usage", { headers: KEY });
    expect(res.status).toBe(500);
    expect(await errors(failing)).toBe("1");
  });

  // Independent review of #641: a 503 a route sends on purpose must not move the alert. With
  // sign-up switched off, POST /v1/auth/magic-link answers 503 to anyone, without a credential.
  it("does not count a 503 sent on purpose: six refusals of the role gate leave it at 0", async () => {
    const a = app(hanging, { roleGate: () => false });
    for (let i = 0; i < 6; i++)
      expect((await a.request("/v1/usage", { headers: KEY })).status).toBe(503);
    expect(await errors(a)).toBe("0");
  });

  it("does not count the 503 of the switched-off sign-in route", async () => {
    const a = app(hanging, { auth: { disabled: true }, timeoutMs: 2_000 });
    const answers: number[] = [];
    for (let i = 0; i < 6; i++)
      answers.push(
        (
          await a.request("/v1/auth/magic-link", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "a@example.com", turnstile_token: "t" }),
          })
        ).status,
      );
    expect(answers).toEqual([503, 503, 503, 503, 503, 503]);
    expect(await errors(a)).toBe("0");
  });

  it("does not count client errors: 401, 404, 405-like answers stay out", async () => {
    const a = app(hanging);
    expect((await a.request("/v1/usage")).status).toBe(401);
    expect((await a.request("/no-such-path")).status).toBe(404);
    expect(await errors(a)).toBe("0");
  });

  it("does not count the 503 of /ready itself: a database that is down must not raise the number by being polled", async () => {
    const a = app(hanging);
    for (let i = 0; i < 4; i++) expect((await a.request("/ready")).status).toBe(503);
    expect((await a.request("/health")).status).toBe(200);
    expect(await errors(a)).toBe("0");
  });

  it("the header is on the 503 answer of /ready too, and the body is what it was", async () => {
    const a = app(hanging);
    await a.request("/v1/usage", { headers: KEY });
    const res = await a.request("/ready");
    expect(res.status).toBe(503);
    expect(res.headers.get(ERRORS_HEADER)).toBe("1");
    expect(await res.json()).toEqual({ status: "not_ready", reason: "database" });
  });

  it("no other route carries the header, and each app has its own count", async () => {
    const [a, b] = [app(hanging), app(hanging)];
    const res = await a.request("/v1/usage", { headers: KEY });
    expect(res.headers.get(ERRORS_HEADER)).toBeNull();
    expect((await a.request("/health")).headers.get(ERRORS_HEADER)).toBeNull();
    expect(await errors(a)).toBe("1");
    expect(await errors(b)).toBe("0");
  });

  it("the window moves with the clock given to the app's counter", async () => {
    let now = 5_000 * MIN;
    const a = app(hanging, { errorCounter: new ErrorCounter(() => now) });
    await a.request("/v1/usage", { headers: KEY });
    expect(await errors(a)).toBe("1");
    now += 6 * MIN;
    expect(await errors(a)).toBe("0");
  });
});

// The same through the real HTTP server of `main()` (development: a lazy pool on a closed port, no
// role gate): the header must be set on the answer the node server sends, not only in-process.
describe("the wired process", () => {
  it("GET /ready answers with the header; a database that is down is a 503 on purpose and is not counted", async () => {
    const { main } = await import("../src/main.js");
    const api = await main({
      LEVYRAIL_ENV: "development",
      DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
      LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
      LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
      LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
      LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
      LEVYRAIL_SIGNUPS_ENABLED: "false",
      PORT: "0",
    });
    try {
      const origin = `http://127.0.0.1:${String(api.port)}`;
      const first = await fetch(`${origin}/ready`);
      expect(first.status).toBe(503);
      expect(first.headers.get(ERRORS_HEADER)).toBe("0");
      // the database is unreachable: the rate limiter fails closed with its own 503 (the rule
      // `api_ready` is the alert for that), which is not an unexpected error
      const failed = await fetch(`${origin}/v1/usage`, { headers: KEY });
      expect(failed.status).toBe(503);
      expect(failed.headers.get(ERRORS_HEADER)).toBeNull();
      const second = await fetch(`${origin}/ready`);
      expect(second.headers.get(ERRORS_HEADER)).toBe("0");
      expect(await second.json()).toEqual({ status: "not_ready", reason: "database" });
    } finally {
      await api.close();
    }
  });
});
