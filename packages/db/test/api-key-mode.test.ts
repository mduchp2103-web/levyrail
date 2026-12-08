// Issue #849 (Codex round 6): a key of the other environment is refused where the process knows
// its own (ADR-005 §2.9: `live` only in production). PGlite, all migrations; two orgs.
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiKeyError, type Db, createApiKey, verifyApiKey } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { freshPglite } from "./pglite.js";

const pepper = "test-pepper-test-pepper-test-pepper-0123";
let db: Db;
let client: PGlite;
let A = "";
let B = "";

beforeAll(async () => {
  ({ db, client } = await freshPglite());
  A = await createOrg(db, "A");
  B = await createOrg(db, "B");
});
afterAll(async () => {
  await client.close();
});

const outcome = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof ApiKeyError ? e.reason : "other";
  }
  return "accepted";
};

describe("a key is verified against the mode of the process (#849)", () => {
  it("a live key is refused by a test process and a test key by a live one", async () => {
    const live = await createApiKey(db, A, ["actions:write"], { pepper, mode: "live" });
    const test = await createApiKey(db, B, ["actions:write"], { pepper, mode: "test" });
    expect(await outcome(verifyApiKey(db, live.key, { pepper, mode: "test" }))).toBe("wrong_mode");
    expect(await outcome(verifyApiKey(db, test.key, { pepper, mode: "live" }))).toBe("wrong_mode");
  });

  it("a key of the same mode still passes, with the org it was made for", async () => {
    const live = await createApiKey(db, A, ["actions:write"], { pepper, mode: "live" });
    const test = await createApiKey(db, B, ["actions:read"], { pepper, mode: "test" });
    expect((await verifyApiKey(db, live.key, { pepper, mode: "live" })).orgId).toBe(A);
    expect((await verifyApiKey(db, test.key, { pepper, mode: "test" })).orgId).toBe(B);
  });

  it("the mode is checked before the secret: a right secret of the wrong mode never gets in", async () => {
    const live = await createApiKey(db, A, ["actions:write"], { pepper, mode: "live" });
    // Same 8 public characters and same secret, only the environment word changed: the row does
    // not exist under that prefix, and the mode says so before any lookup.
    const swapped = live.key.replace("lr_live_", "lr_test_");
    expect(await outcome(verifyApiKey(db, swapped, { pepper, mode: "live" }))).toBe("wrong_mode");
    expect(await outcome(verifyApiKey(db, swapped, { pepper, mode: "test" }))).toBe("unknown");
  });

  it("no mode given keeps the old behaviour (verification by prefix alone)", async () => {
    const live = await createApiKey(db, A, ["actions:write"], { pepper, mode: "live" });
    expect((await verifyApiKey(db, live.key, { pepper })).orgId).toBe(A);
  });
});
