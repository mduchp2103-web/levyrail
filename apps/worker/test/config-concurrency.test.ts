// L2-3: LEVYRAIL_WORKER_CONCURRENCY, default 1 (the loop as before); refused at start-up out of
// 1..16 or when it leaves the loop's passes no connection of the pool.
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/index.js";

describe("LEVYRAIL_WORKER_CONCURRENCY", () => {
  it("defaults to 1 and reads a value within its bounds", () => {
    expect(loadConfig({}).concurrency).toBe(1);
    expect(loadConfig({ LEVYRAIL_WORKER_CONCURRENCY: "4" }).concurrency).toBe(4);
    expect(
      loadConfig({ LEVYRAIL_WORKER_CONCURRENCY: "16", LEVYRAIL_DB_POOL_MAX: "20" }).concurrency,
    ).toBe(16);
  });
  it.each([
    [{ LEVYRAIL_WORKER_CONCURRENCY: "0" }],
    [{ LEVYRAIL_WORKER_CONCURRENCY: "-2" }],
    [{ LEVYRAIL_WORKER_CONCURRENCY: "2.5" }],
    [{ LEVYRAIL_WORKER_CONCURRENCY: "17", LEVYRAIL_DB_POOL_MAX: "40" }],
    // The pool's default is 10: 10 leaves no connection for the loop's own passes.
    [{ LEVYRAIL_WORKER_CONCURRENCY: "10" }],
    [{ LEVYRAIL_WORKER_CONCURRENCY: "3", LEVYRAIL_DB_POOL_MAX: "3" }],
  ])("refuses %o", (env) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
  });
});
