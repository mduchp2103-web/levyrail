// The webhook endpoint routes need LEVYRAIL_PII_KEK (ADR-028 §2.5). Unset: no store, so the routes are
// absent, and start-up prints nothing (an optional feature). Set but not usable: no store and one fixed
// line, never the value. Usable: the store is given to the app, which registers the routes (the 404
// versus 401 of the app is in webhook-routes.test.ts, which builds the app with and without a store).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@levyrail/db";
import { webhookDeps } from "../src/main.js";

// The store is built lazily around the pool: nothing touches it at construction.
const db = {} as unknown as Db;

afterEach(() => {
  vi.restoreAllMocks();
});

const run = (env: Record<string, string>) => {
  const printed: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    printed.push(a.map(String).join(" "));
  });
  return { deps: webhookDeps(db, env), printed };
};

describe("webhookDeps and LEVYRAIL_PII_KEK", () => {
  it("unset or empty: no store, nothing printed", () => {
    for (const env of [{}, { LEVYRAIL_PII_KEK: "" }]) {
      const { deps, printed } = run(env);
      expect(deps).toEqual({});
      expect(printed).toEqual([]);
    }
  });

  it("set but not usable: no store, one fixed line, without any part of the value", () => {
    const bad = "canary-not-32-bytes-Qx7Lm2Vt9Rz4";
    const { deps, printed } = run({ LEVYRAIL_PII_KEK: bad });
    expect(deps).toEqual({});
    expect(printed).toEqual(["api webhook endpoints: off (LEVYRAIL_PII_KEK is not usable)"]);
    expect(printed.join("\n")).not.toContain(bad);
  });

  it("usable: a store, nothing printed", () => {
    const { deps, printed } = run({ LEVYRAIL_PII_KEK: Buffer.alloc(32, 0x21).toString("base64") });
    expect(Object.keys(deps)).toEqual(["webhooks"]);
    expect(printed).toEqual([]);
  });
});
