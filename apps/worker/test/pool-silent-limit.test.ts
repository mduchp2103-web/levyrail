// F13-21: the silence limit of the worker's connections against the limits around it.
import { expect, it } from "vitest";
import { SILENT_CONNECTION_MS, createWorkerPool } from "../src/main.js";
import { STALL_MS } from "../src/watchdog.js";

it("is over the database's own 60 s for a transaction and under the watchdog", () => {
  expect(SILENT_CONNECTION_MS).toBeGreaterThan(60_000 + 10_000);
  expect(SILENT_CONNECTION_MS).toBeLessThan(STALL_MS / 2);
});

// One dead path takes every connection of the pool. While one of them is waited for, the others must leave the
// pool, or a job would wait the whole limit for each, past the watchdog.
it("is over the time a connection may wait in the pool", async () => {
  const pool = createWorkerPool("postgres://u:p@127.0.0.1:1/d");
  expect(pool.options.idleTimeoutMillis).toBeGreaterThan(0);
  expect(pool.options.idleTimeoutMillis).toBeLessThan(SILENT_CONNECTION_MS / 2);
  await pool.end();
});
