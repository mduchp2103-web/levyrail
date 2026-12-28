// F13-21: the silence limit of the worker's connections against the limits around it.
import { expect, it } from "vitest";
import { SILENT_CONNECTION_MS } from "../src/main.js";
import { STALL_MS } from "../src/watchdog.js";

it("is over the database's own 60 s for a transaction and under the watchdog", () => {
  expect(SILENT_CONNECTION_MS).toBeGreaterThan(60_000 + 10_000);
  expect(SILENT_CONNECTION_MS).toBeLessThan(STALL_MS / 2);
});
