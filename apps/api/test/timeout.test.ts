// LEV-014 (issue #173 point 5, docs/api-spec-v1.md §5.1): a request that exceeds the time budget
// is answered with the neutral, retryable `service_unavailable` (503), not a tax-era code.
// No tenant data is read: the database of this app never answers.
import { PROBLEMS, PROBLEM_CONTENT_TYPE, Problem } from "@levyrail/contracts";
import { expect, it } from "vitest";
import { type ApiDeps, createApp } from "../src/index.js";

/** A database handle on which every call, chained or awaited, never settles. */
const hanging: unknown = new Proxy(function hang() {}, {
  get: (_target, prop) => (prop === "then" ? () => undefined : hanging),
  apply: () => hanging,
});

const app = () =>
  createApp({
    db: hanging,
    apiKey: { pepper: "p".repeat(32) },
    logger: { error: () => undefined },
    now: () => new Date(),
    timeoutMs: 20,
  } as unknown as ApiDeps);

it("the code exists, is 503 and retryable", () => {
  expect(PROBLEMS.service_unavailable).toEqual({
    status: 503,
    title: "Service temporarily unavailable",
    retryable: true,
  });
});

it("a request over the time budget gets 503 service_unavailable as a problem document", async () => {
  for (const [method, path] of [
    ["GET", "/v1/actions/00000000-0000-7000-8000-000000000000"],
    ["POST", "/v1/actions"],
  ] as const) {
    const res = await app().request(path, {
      method,
      headers: {
        Authorization: `Bearer lr_test_aaaaaaaa_${"a".repeat(43)}`,
        "Content-Type": "application/json",
      },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("Content-Type")).toBe(PROBLEM_CONTENT_TYPE);
    const problem = Problem.parse(await res.json());
    expect(problem.code).toBe("service_unavailable");
    expect(problem.retryable).toBe(true);
    expect(JSON.stringify(problem)).not.toMatch(/tax|quote/i);
  }
});

it("a request inside the budget is not touched by the timeout", async () => {
  const res = await app().request("/health");
  expect(res.status).toBe(200);
});
