// The retry rule of docs/api-spec-v1.md §1.8, one case at a time: a client may resend any GET and
// a POST that carries an Idempotency-Key, after a network error, a timeout or a problem with
// `retryable: true`; it never resends a request that changes state and has no key; and it never
// retries sooner than Retry-After says.
import { describe, expect, it } from "vitest";
import { decideRetry, parseRetryAfter, type Failure, type RetryInput } from "../src/retry.js";

const base = {
  method: "GET",
  hasIdempotencyKey: false,
  retriesDone: 0,
  maxRetries: 2,
  maxWaitMs: 10_000,
  random: () => 0.5,
} satisfies Omit<RetryInput, "failure">;
const network: Failure = { kind: "network" };
const problem = (retryable: boolean, retryAfterSeconds?: number): Failure => ({
  kind: "problem",
  retryable,
  ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
});
const decide = (over: Partial<RetryInput> & { failure: Failure }) =>
  decideRetry({ ...base, ...over });

describe("what may be sent again", () => {
  it("resends a GET after a network error or a retryable problem, with no key", () => {
    expect(decide({ failure: network }).retry).toBe(true);
    expect(decide({ failure: problem(true) }).retry).toBe(true);
    expect(decide({ method: "HEAD", failure: network }).retry).toBe(true);
    expect(decide({ method: "get", failure: network }).retry).toBe(true);
  });

  it("resends a POST only when it carries an Idempotency-Key", () => {
    for (const failure of [network, problem(true)]) {
      expect(decide({ method: "POST", hasIdempotencyKey: true, failure }).retry).toBe(true);
      expect(decide({ method: "POST", hasIdempotencyKey: false, failure })).toEqual({
        retry: false,
        reason: "not_safe_to_resend",
      });
    }
    // any method that changes state, a key or not at all
    for (const method of ["PUT", "PATCH", "DELETE"])
      expect(decide({ method, failure: network })).toEqual({
        retry: false,
        reason: "not_safe_to_resend",
      });
    // a key lets a POST go again (spec §1.8), no other method
    expect(decide({ method: "DELETE", hasIdempotencyKey: true, failure: network }).retry).toBe(
      false,
    );
  });

  it("never retries a problem that says it is not retryable, whatever the method", () => {
    expect(decide({ failure: problem(false) })).toEqual({ retry: false, reason: "not_retryable" });
    expect(decide({ method: "POST", hasIdempotencyKey: true, failure: problem(false, 1) })).toEqual(
      { retry: false, reason: "not_retryable" },
    );
  });

  it("retries a gateway answer with no problem body only for 429, 502, 503 and 504", () => {
    for (const status of [429, 502, 503, 504])
      expect(decide({ failure: { kind: "http", status } }).retry, String(status)).toBe(true);
    for (const status of [400, 401, 403, 404, 409, 422, 500, 501, 505])
      expect(decide({ failure: { kind: "http", status } }), String(status)).toEqual({
        retry: false,
        reason: "not_retryable",
      });
  });

  it("stops when the retries are used up", () => {
    expect(decide({ retriesDone: 2, failure: network })).toEqual({
      retry: false,
      reason: "no_retries_left",
    });
    expect(decide({ retriesDone: 1, failure: network }).retry).toBe(true);
    expect(decide({ maxRetries: 0, failure: network })).toEqual({
      retry: false,
      reason: "no_retries_left",
    });
    // the safety rule is said first: raising `maxRetries` cannot make this request safe to resend
    expect(decide({ method: "POST", retriesDone: 5, failure: network })).toEqual({
      retry: false,
      reason: "not_safe_to_resend",
    });
  });
});

describe("how long to wait", () => {
  it("waits exactly what Retry-After says, never less", () => {
    expect(decide({ failure: problem(true, 3) })).toEqual({ retry: true, waitMs: 3000 });
    expect(decide({ failure: problem(true, 0) })).toEqual({ retry: true, waitMs: 0 });
    expect(decide({ failure: { kind: "http", status: 503, retryAfterSeconds: 2 } })).toEqual({
      retry: true,
      waitMs: 2000,
    });
    // jitter never shortens a server's instruction
    expect(decide({ failure: problem(true, 3), random: () => 0 })).toEqual({
      retry: true,
      waitMs: 3000,
    });
  });

  it("leaves a Retry-After longer than it will wait to the caller", () => {
    expect(decide({ failure: problem(true, 11) })).toEqual({
      retry: false,
      reason: "retry_after_too_long",
    });
    expect(decide({ failure: problem(true, 10) })).toEqual({ retry: true, waitMs: 10_000 });
    expect(decide({ maxWaitMs: 1000, failure: problem(true, 2) })).toEqual({
      retry: false,
      reason: "retry_after_too_long",
    });
    // a daily quota asks for hours
    expect(decide({ failure: problem(true, 40_000) }).retry).toBe(false);
  });

  it("backs off exponentially with jitter between half and the whole of the step, up to the cap", () => {
    const wait = (retriesDone: number, random: number, maxWaitMs = 10_000) => {
      const d = decide({
        retriesDone,
        maxRetries: 10,
        maxWaitMs,
        random: () => random,
        failure: network,
      });
      return d.retry ? d.waitMs : -1;
    };
    expect(wait(0, 0)).toBe(125); // 250 * 0.5
    expect(wait(0, 0.999)).toBe(250);
    expect(wait(1, 0.5)).toBe(375); // 500 * 0.75
    expect(wait(2, 0)).toBe(500); // 1000 * 0.5
    expect(wait(6, 0.999)).toBe(10_000); // 16000 capped
    expect(wait(3, 0.999, 1000)).toBe(1000);
  });

  it("uses Math.random when no source is given, and stays in range", () => {
    const d = decideRetry({
      method: "GET",
      hasIdempotencyKey: false,
      retriesDone: 0,
      maxRetries: 2,
      maxWaitMs: 10_000,
      failure: network,
    });
    expect(d.retry).toBe(true);
    if (d.retry) {
      expect(d.waitMs).toBeGreaterThanOrEqual(125);
      expect(d.waitMs).toBeLessThanOrEqual(250);
    }
  });
});

describe("numbers that are not valid never make a request go again", () => {
  const net: Failure = { kind: "network" };
  const invalid = { retry: false, reason: "invalid_input" };

  it("stops when the number of retries is not a whole number of 0 or more", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(decide({ maxRetries: bad, retriesDone: 99, failure: net })).toEqual(invalid);
      expect(decide({ retriesDone: bad, failure: net })).toEqual(invalid);
    }
    expect(decide({ maxRetries: undefined as unknown as number, failure: net })).toEqual(invalid);
  });

  it("stops when the longest wait is not a finite number from 0 to the largest timer", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 2_147_483_648]) {
      expect(decide({ maxWaitMs: bad, failure: net })).toEqual(invalid);
      expect(decide({ maxWaitMs: bad, failure: problem(true, 3) })).toEqual(invalid);
    }
  });

  it("does not read a Retry-After that is not a number of 0 or more as no wait", () => {
    for (const bad of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(decide({ failure: problem(true, bad) })).toEqual({
        retry: false,
        reason: "retry_after_unreadable",
      });
      expect(decide({ failure: { kind: "http", status: 503, retryAfterSeconds: bad } })).toEqual({
        retry: false,
        reason: "retry_after_unreadable",
      });
    }
  });

  it("keeps the jitter in [0, 1): a source outside it, or NaN, does not give a wait out of range", () => {
    const at = (random: () => number) => decide({ random, failure: net });
    expect(at(() => -1)).toEqual({ retry: true, waitMs: 125 });
    expect(at(() => 5)).toEqual({ retry: true, waitMs: 250 });
    expect(at(() => Number.NaN)).toEqual({ retry: true, waitMs: 188 });
  });

  it("sends a request that changes state again only for a POST, never a PUT, PATCH or DELETE", () => {
    for (const method of ["PUT", "PATCH", "DELETE"])
      expect(decide({ method, hasIdempotencyKey: true, failure: net })).toEqual({
        retry: false,
        reason: "not_safe_to_resend",
      });
  });
});

describe("Retry-After read against a clock that is not a number", () => {
  it("is unreadable when the current time is not finite", () => {
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY])
      expect(parseRetryAfter("Sun, 06 Nov 1994 08:49:37 GMT", now)).toEqual({ unreadable: true });
    expect(parseRetryAfter("3", Number.NaN)).toEqual({ seconds: 3 });
  });
});
