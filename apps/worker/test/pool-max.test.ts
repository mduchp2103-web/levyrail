// Issue #237 (C7, deploy spec §10): the worker's pool is bounded by LEVYRAIL_DB_POOL_MAX, the
// variable the API reads, so the database's connection budget can be computed from declared
// maxima.
import { expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { createWorkerPool } from "../src/main.js";

const good = { NODE_ENV: "development", LEVYRAIL_ENV: "development" };

it("reads LEVYRAIL_DB_POOL_MAX: default 10, a value from 2 to 100, anything else refused by name", () => {
  expect(loadConfig(good).poolMax).toBe(10);
  expect(loadConfig({ ...good, LEVYRAIL_DB_POOL_MAX: "" }).poolMax).toBe(10);
  for (const v of ["2", "7", "100"])
    expect(loadConfig({ ...good, LEVYRAIL_DB_POOL_MAX: v }).poolMax).toBe(Number(v));
  for (const v of ["0", "1", "101", "1000", "-3", "2.5", "ten", " 5"]) {
    expect(() => loadConfig({ ...good, LEVYRAIL_DB_POOL_MAX: v })).toThrow(ConfigError);
    expect(() => loadConfig({ ...good, LEVYRAIL_DB_POOL_MAX: v })).toThrow(/LEVYRAIL_DB_POOL_MAX/);
  }
});

it("the pool is built with that maximum (and 10 when none is given)", async () => {
  const url = "postgres://u:p@127.0.0.1:1/db";
  const [three, standard] = [createWorkerPool(url, 100, 3), createWorkerPool(url)];
  try {
    expect([three.options.max, standard.options.max]).toEqual([3, 10]);
  } finally {
    await three.end();
    await standard.end();
  }
});
