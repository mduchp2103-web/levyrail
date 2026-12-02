// The call with its retries, against a fake `fetch` (docs/api-spec-v1.md §1.6–§1.8): what is sent
// again, with which key, after how long, and what the error says when it stops.
import { describe, expect, it } from "vitest";
import { LevyrailNetworkError } from "../src/index.js";
import { createSender, type SenderOptions } from "../src/send.js";
import type { Call } from "../src/transport.js";

const KEY = "lr_test_abcd1234_" + "A".repeat(43);
type Reply = Response | Error | "hang";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
const problem = (status: number, code: string, retryable: boolean, headers = {}) =>
  json({ type: `urn:p:${code}`, title: code, status, code, retryable }, status, {
    "Content-Type": "application/problem+json",
    ...headers,
  });
const gw = (status: number, headers: Record<string, string> = {}) =>
  new Response("<html/>", { status, headers });
const down = () => new TypeError("fetch failed");

function setup(replies: Reply[], over: Partial<SenderOptions> = {}) {
  const seen: { method: string | undefined; key: string | undefined; body: unknown }[] = [];
  const slept: number[] = [];
  const queue = [...replies];
  let n = 0;
  const { send } = createSender({
    apiKey: KEY,
    baseUrl: "https://api.example.test",
    newIdempotencyKey: () => `key-${String(++n)}`,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
    fetch: (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      seen.push({ method: init?.method, key: headers["Idempotency-Key"], body: init?.body });
      const next = queue.shift();
      if (next === undefined) return Promise.reject(new Error("no reply left"));
      if (next === "hang")
        return new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    ...over,
  });
  return { send, seen, slept };
}
const get: Call = { method: "GET", path: "/v1/usage" };
const create: Call = { method: "POST", path: "/v1/actions", body: { a: 1 }, creates: true };
const plain: Call = { method: "POST", path: "/v1/actions/x/cancel", body: {} };
/** What a failed call throws, whichever of the two errors it is. */
interface Thrown {
  readonly name: string;
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly outcomeUnknown: boolean;
  readonly attempts: number;
  readonly idempotencyKey: string | undefined;
  readonly timedOut: boolean;
  readonly retryAfterSeconds: number | undefined;
}
const fails = async (p: Promise<unknown>) => (await p.catch((e: unknown) => e)) as Thrown;

describe("what it will send again", () => {
  it("retries a GET after a network error, and returns what the second try gives", async () => {
    const { send, seen, slept } = setup([down(), json({ plan: "free" })]);
    expect(await send(get)).toEqual({ plan: "free" });
    expect(seen).toHaveLength(2);
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeGreaterThan(0);
  });

  it("resends a create with the SAME Idempotency-Key and the same body", async () => {
    const { send, seen } = setup([
      down(),
      problem(503, "service_unavailable", true),
      json({ ok: 1 }, 201),
    ]);
    expect(await send(create)).toEqual({ ok: 1 });
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map((s) => s.key))).toEqual(new Set(['"key-1"']));
    expect(new Set(seen.map((s) => s.body)).size).toBe(1);
  });

  it("never resends a request that changes state and has no key, and says the outcome is unknown", async () => {
    const { send, seen } = setup([down(), json({})]);
    const e = await fails(send(plain));
    expect(e).toBeInstanceOf(LevyrailNetworkError);
    expect([e.outcomeUnknown, e.timedOut, e.attempts, e.idempotencyKey]).toEqual([
      true,
      false,
      1,
      undefined,
    ]);
    expect(seen).toHaveLength(1);
    // a problem that the server calls retryable is not enough either
    const { send: s2, seen: seen2 } = setup([problem(409, "policy_changed", true), json({})]);
    const p = await fails(s2(plain));
    expect([p.code, p.retryable, p.attempts, p.outcomeUnknown, seen2.length]).toEqual([
      "policy_changed",
      true,
      1,
      false,
      1,
    ]);
  });

  it("does not resend POST /v1/kill-switch without a key (the safe side of §1.8; the route table may open it)", async () => {
    const ks: Call = { method: "POST", path: "/v1/kill-switch", body: { scope: "org" } };
    const { send, seen } = setup([down(), json({})]);
    expect((await fails(send(ks))).outcomeUnknown).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it("never resends a DELETE, with or without a key", async () => {
    for (const creates of [false, true]) {
      const { send, seen } = setup([down(), json({})]);
      const e = await fails(send({ method: "DELETE", path: "/v1/x", creates }));
      expect([e.outcomeUnknown, seen.length]).toEqual([true, 1]);
    }
  });

  it("says the outcome is unknown when a create ran out of retries, and gives the key back", async () => {
    const { send, seen } = setup([down(), down(), down()], { maxRetries: 2 });
    const e = await fails(send(create));
    expect([e.outcomeUnknown, e.attempts, e.idempotencyKey, seen.length]).toEqual([
      true,
      3,
      "key-1",
      3,
    ]);
    // resending with that key sends that key
    const { send: again, seen: s2 } = setup([json({})]);
    await again({ ...create, options: { idempotencyKey: e.idempotencyKey as string } });
    expect(s2[0]?.key).toBe('"key-1"');
    // a read has nothing to settle, and no key
    const { send: s3 } = setup([down()], { maxRetries: 0 });
    const r = await fails(s3(get));
    expect([r.outcomeUnknown, r.idempotencyKey]).toEqual([false, undefined]);
  });

  it("calls a bare gateway 5xx on a request that changes state an unknown outcome", async () => {
    for (const status of [500, 502, 503, 504]) {
      const { send, seen } = setup([gw(status), json({})]);
      const e = await fails(send(plain));
      expect([e.code, e.status, e.outcomeUnknown, e.idempotencyKey, seen.length]).toEqual([
        "unknown",
        status,
        true,
        undefined,
        1,
      ]);
    }
    const { send, seen } = setup([gw(504), gw(504), gw(504)]);
    const e = await fails(send(create));
    expect([e.outcomeUnknown, e.idempotencyKey, e.attempts, seen.length]).toEqual([
      true,
      "key-1",
      3,
      3,
    ]);
    // a 404 says "not done"; a read has nothing to settle
    const { send: s2 } = setup([gw(404), gw(502), gw(502), gw(502)]);
    expect((await fails(s2(plain))).outcomeUnknown).toBe(false);
    const read = await fails(s2(get));
    expect([read.code, read.status, read.attempts, read.outcomeUnknown]).toEqual([
      "unknown",
      502,
      3,
      false,
    ]);
  });

  it("does not call a 4xx of the API an unknown outcome, even after the retries, and hands back the key", async () => {
    const { send } = setup([
      problem(429, "rate_limited", true),
      problem(429, "rate_limited", true),
      problem(429, "rate_limited", true),
    ]);
    const e = await fails(send(create));
    expect([e.code, e.outcomeUnknown, e.idempotencyKey, e.attempts]).toEqual([
      "rate_limited",
      false,
      "key-1",
      3,
    ]);
  });

  it("never retries a problem that is not retryable", async () => {
    const { send, seen } = setup([problem(400, "validation_failed", false), json({})]);
    const e = await fails(send(create));
    expect([e.code, e.attempts, seen.length]).toEqual(["validation_failed", 1, 1]);
  });

  it("returns an accepted or UNKNOWN answer as it is, and never sends again after it (N2 of #635)", async () => {
    const pending = { execution: { status: "UNKNOWN" }, retryable: true };
    const { send, seen } = setup([json(pending, 202), json({})]);
    expect(await send(create)).toEqual(pending);
    expect(seen).toHaveLength(1);
  });

  it("times out an attempt, and then follows the same rules", async () => {
    const { send, seen } = setup(["hang", "hang", "hang"], { timeoutMs: 5 });
    const e = await fails(send(get));
    expect([e.name, e.timedOut, e.attempts, seen.length]).toEqual([
      "LevyrailNetworkError",
      true,
      3,
      3,
    ]);
    const { send: s2 } = setup(["hang"], { timeoutMs: 5, maxRetries: 0 });
    expect(await fails(s2(create))).toMatchObject({
      timedOut: true,
      outcomeUnknown: true,
      attempts: 1,
    });
  });

  it("refuses a redirect and does not send it again, key or not", async () => {
    const { send, seen } = setup([
      new Response(null, { status: 307, headers: { Location: "/" } }),
      json({}),
    ]);
    const e = await fails(send(create));
    expect([e.code, e.outcomeUnknown, seen.length]).toEqual(["unexpected_redirect", false, 1]);
  });
});

describe("how long it waits", () => {
  it("waits what Retry-After says, and leaves a long one to the caller", async () => {
    const { send, slept } = setup([
      problem(429, "rate_limited", true, { "Retry-After": "3" }),
      json({}),
    ]);
    await send(get);
    expect(slept).toEqual([3000]);
    const {
      send: s2,
      seen,
      slept: w2,
    } = setup([problem(429, "quota_exceeded", true, { "Retry-After": "3600" }), json({})]);
    const e = await fails(s2(get));
    expect([e.code, e.retryAfterSeconds, e.attempts, seen.length, w2.length]).toEqual([
      "quota_exceeded",
      3600,
      1,
      1,
      0,
    ]);
  });

  it("waits until an HTTP date, rounded up, and leaves a date that is too far or unreadable to the caller", async () => {
    const at = Date.parse("2026-12-02T10:00:00.400Z");
    const { send, slept } = setup(
      [gw(503, { "Retry-After": "Wed, 02 Dec 2026 10:00:05 GMT" }), json({})],
      { now: () => at },
    );
    await send(get);
    expect(slept).toEqual([5000]);
    for (const header of ["Wed, 02 Dec 2026 11:00:00 GMT", "soon", "-1", "1.5"]) {
      const { send: s, seen } = setup([gw(503, { "Retry-After": header }), json({})], {
        now: () => at,
      });
      const e = await fails(s(get));
      expect([e.status, seen.length], header).toEqual([503, 1]);
    }
  });

  it("backs off between retries without exceeding maxWaitMs, with the real timer when none is injected", async () => {
    const { send } = setup([down(), down(), json({ ok: 1 })], {
      maxWaitMs: 1,
      sleep: undefined as never,
    });
    expect(await send(get)).toEqual({ ok: 1 });
  });
});

describe("an earlier attempt that got no answer is not forgotten", () => {
  it("keeps the outcome unknown when a later attempt is answered with a refusal, an unreadable answer or a redirect", async () => {
    const later: Reply[] = [
      problem(409, "conflict", false),
      gw(404),
      new Response(null, { status: 302, headers: { Location: "/" } }),
      new Response("<html>ok</html>", { status: 200 }),
    ];
    for (const [i, reply] of later.entries()) {
      const { send } = setup([down(), reply]);
      const e = await fails(send(create));
      expect([e.outcomeUnknown, e.attempts, e.idempotencyKey], `reply ${String(i)}`).toEqual([
        true,
        2,
        "key-1",
      ]);
    }
  });

  it("keeps it unknown when a retryable answer sits between the lost attempt and the last one", async () => {
    // no answer, then a retryable refusal, then a plain one: the first attempt may have been done
    const { send, seen } = setup([
      down(),
      problem(429, "rate_limited", true),
      problem(409, "conflict", false),
    ]);
    const e = await fails(send(create));
    expect([e.code, e.attempts, e.outcomeUnknown, e.idempotencyKey, seen.length]).toEqual([
      "conflict",
      3,
      true,
      "key-1",
      3,
    ]);
  });

  it("does not invent it for a read, or for a clean refusal on the first attempt", async () => {
    const { send } = setup([down(), problem(404, "not_found", false)]);
    expect((await fails(send(get))).outcomeUnknown).toBe(false);
    const { send: s2 } = setup([problem(409, "conflict", false)]);
    expect((await fails(s2(create))).outcomeUnknown).toBe(false);
  });
});

describe("options that would make it resend without end", () => {
  it("refuses a retry count or a wait that is not a sensible number", () => {
    for (const maxRetries of [-1, 1.5, 11, NaN, Infinity])
      expect(() => setup([], { maxRetries }), String(maxRetries)).toThrow(TypeError);
    for (const maxWaitMs of [-1, NaN, Infinity, 86_400_001, 1e300])
      expect(() => setup([], { maxWaitMs }), String(maxWaitMs)).toThrow(TypeError);
    expect(() => setup([], { maxRetries: 10, maxWaitMs: 86_400_000 })).not.toThrow();
    expect(() => setup([], { maxRetries: 0, maxWaitMs: 0 })).not.toThrow();
  });

  it("checks the call before sending anything", async () => {
    const { send, seen } = setup([json({})]);
    await expect(
      send({ method: "GET", path: "/v1/actions/{id}", id: ".." }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(seen).toHaveLength(0);
  });
});
