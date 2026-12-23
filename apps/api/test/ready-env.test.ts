// `GET /ready` names the environment the process runs as in the `Levyrail-Env` header, so an operator
// sees from outside whether a service started as staging or production (coordinator 7996914407).
// Two tenants: N/A, as in ready.test.ts: the route reads no tenant data and the header is one of three words.
import type { RuntimeEnv } from "@levyrail/contracts";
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

// The wiring: `main()` must pass the checked environment to the app, or production would silently lose
// the header (same pattern as error-counter.test.ts: development, a lazy pool on a closed port).
describe("the wired process", () => {
  it("GET /ready of main() carries the header of its LEVYRAIL_ENV", async () => {
    const { main } = await import("../src/main.js");
    const api = await main({
      LEVYRAIL_ENV: "development",
      DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
      LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
      LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
      LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
      LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
      LEVYRAIL_SIGNUPS_ENABLED: "false",
      PORT: "0",
    });
    try {
      const res = await fetch(`http://127.0.0.1:${String(api.port)}/ready`);
      expect(res.status).toBe(503);
      expect(res.headers.get("Levyrail-Env")).toBe("development");
    } finally {
      await api.close();
    }
  });
});
