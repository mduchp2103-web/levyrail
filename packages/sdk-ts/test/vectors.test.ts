// The retry rule as data (tests/contract/vectors/retry.json): the same cases that the Python SDK
// must pass, so the two SDKs cannot drift apart on when a request is sent again.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decideRetry, parseRetryAfter, type Failure } from "../src/retry.js";

interface Vector {
  readonly name: string;
  readonly input: {
    readonly method: string;
    readonly has_idempotency_key: boolean;
    readonly retries_done: number;
    readonly max_retries: number;
    readonly max_wait_ms: number;
    readonly random: number;
    readonly failure:
      | { readonly kind: "network" }
      | {
          readonly kind: "problem";
          readonly retryable: boolean;
          readonly retry_after_seconds?: number;
          readonly retry_after_unreadable?: boolean;
        }
      | {
          readonly kind: "http";
          readonly status: number;
          readonly retry_after_seconds?: number;
          readonly retry_after_unreadable?: boolean;
        };
  };
  readonly expected:
    | { readonly retry: true; readonly wait_ms: number }
    | { readonly retry: false; readonly reason: string };
}

const file = new URL("../../../tests/contract/vectors/retry.json", import.meta.url);
const { cases } = JSON.parse(readFileSync(file, "utf8")) as { cases: Vector[] };

const failureOf = (f: Vector["input"]["failure"]): Failure => {
  if (f.kind === "network") return { kind: "network" };
  const after = {
    ...(f.retry_after_seconds === undefined ? {} : { retryAfterSeconds: f.retry_after_seconds }),
    ...(f.retry_after_unreadable === true ? { retryAfterUnreadable: true } : {}),
  };
  return f.kind === "problem"
    ? { kind: "problem", retryable: f.retryable, ...after }
    : { kind: "http", status: f.status, ...after };
};

describe("the shared retry vectors", () => {
  it("has the cases that make them a conformance suite", () => {
    expect(cases.length).toBeGreaterThanOrEqual(60);
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const i = c.input;
    const decision = decideRetry({
      method: i.method,
      hasIdempotencyKey: i.has_idempotency_key,
      retriesDone: i.retries_done,
      maxRetries: i.max_retries,
      maxWaitMs: i.max_wait_ms,
      failure: failureOf(i.failure),
      random: () => i.random,
    });
    expect(decision.retry ? { retry: true, wait_ms: decision.waitMs } : decision).toEqual(
      c.expected,
    );
  });
});

interface AfterVector {
  readonly name: string;
  readonly input: { readonly header: string | null; readonly now_ms: number };
  readonly expected:
    { readonly absent: true } | { readonly seconds: number } | { readonly unreadable: true };
}
const afterFile = new URL("../../../tests/contract/vectors/retry-after.json", import.meta.url);
const after = (JSON.parse(readFileSync(afterFile, "utf8")) as { cases: AfterVector[] }).cases;

describe("the shared Retry-After vectors", () => {
  it("has the cases that make them a conformance suite", () => {
    expect(after.length).toBeGreaterThanOrEqual(40);
    expect(new Set(after.map((c) => c.name)).size).toBe(after.length);
    const kinds = new Set(after.map((c) => Object.keys(c.expected)[0]));
    expect([...kinds].sort()).toEqual(["absent", "seconds", "unreadable"]);
  });

  it.each(after.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const read = parseRetryAfter(c.input.header, c.input.now_ms);
    expect(read === undefined ? { absent: true } : read).toEqual(c.expected);
  });
});
