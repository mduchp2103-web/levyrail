// `GET /ready` names the environment the process runs as in the `Levyrail-Env` header, so an operator
// sees from outside whether a service started as staging or production (coordinator 7996914407).
// Two tenants: N/A, as in ready.test.ts: the route reads no tenant data and the header is one of three words.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { PEPPER, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

const appAs = (
  runtimeEnv: "development" | "staging" | "production",
  expectedMigrationHash?: string,
) =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    runtimeEnv,
    ...(expectedMigrationHash === undefined ? {} : { expectedMigrationHash }),
  });

describe("GET /ready: Levyrail-Env", () => {
  it.each(["development", "staging", "production"] as const)("says %s", async (name) => {
    const res = await appAs(name).request("/ready");
    expect(res.status).toBe(200);
    expect(res.headers.get("Levyrail-Env")).toBe(name);
  });

  it("is on the 503 answer too, and the body is unchanged", async () => {
    const res = await appAs("production", "0".repeat(64)).request("/ready");
    expect(res.status).toBe(503);
    expect(res.headers.get("Levyrail-Env")).toBe("production");
    expect(await res.json()).toEqual({ status: "not_ready", reason: "schema" });
  });

  it("is absent when the app is not told its environment, and the 200 body has no environment", async () => {
    const res = await t.app.request("/ready");
    expect(res.headers.get("Levyrail-Env")).toBeNull();
    expect(JSON.stringify(await res.json())).not.toMatch(/staging|production|development/);
  });
});
