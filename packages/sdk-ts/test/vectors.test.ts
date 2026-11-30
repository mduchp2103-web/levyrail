// The retry rule as data (tests/contract/vectors/retry.json): the same cases that the Python SDK
// must pass, so the two SDKs cannot drift apart on when a request is sent again.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decideRetry, type Failure } from "../src/retry.js";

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
        }
      | { readonly kind: "http"; readonly status: number; readonly retry_after_seconds?: number };
  };
  readonly expected:
    | { readonly retry: true; readonly wait_ms: number }
    | { readonly retry: false; readonly reason: string };
}

const file = new URL("../../../tests/contract/vectors/retry.json", import.meta.url);
const { cases } = JSON.parse(readFileSync(file, "utf8")) as { cases: Vector[] };

const failureOf = (f: Vector["input"]["failure"]): Failure => {
  if (f.kind === "network") return { kind: "network" };
  const after =
    f.retry_after_seconds === undefined ? {} : { retryAfterSeconds: f.retry_after_seconds };
  return f.kind === "problem"
    ? { kind: "problem", retryable: f.retryable, ...after }
    : { kind: "http", status: f.status, ...after };
};

describe("the shared retry vectors", () => {
  it("has the cases that make them a conformance suite", () => {
    expect(cases.length).toBeGreaterThanOrEqual(40);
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
