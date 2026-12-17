// recordAnchorBatch (packages/db/src/anchor/jobs.ts): a RangeError while the leaves are serialised
// becomes AnchorBatchTooLargeToSend, and nothing reaches the database; any other error passes
// through as it is (C4's nit on #1540). Pure: the database is a stub that fails the test if called.
import { describe, expect, it } from "vitest";
import { AnchorBatchTooLargeToSend, type Db, recordAnchorBatch } from "../src/index.js";

const claim = {
  jobId: "00000000-0000-4000-8000-000000000001",
  claimToken: "00000000-0000-4000-8000-000000000002",
};
let calls = 0;
const db = {
  execute: () => {
    calls += 1;
    return Promise.reject(new Error("the database must not be called"));
  },
} as unknown as Db;

/** A leaf whose salt throws `err` when read, as a serialisation step past the engine's limit would. */
const leafThrowing = (err: Error) => ({
  signatureId: "00000000-0000-4000-8000-000000000003",
  leafIndex: 0,
  get salt(): Uint8Array {
    throw err;
  },
  path: [],
});

const batch = (err: Error) => ({
  cutAt: new Date("2026-12-17T00:00:00Z"),
  treeSize: 16,
  root: new Uint8Array(32),
  leaves: [leafThrowing(err)],
  chains: ["eip155:84532"],
});

describe("recordAnchorBatch serialisation", () => {
  it("a RangeError while serialising the leaves is AnchorBatchTooLargeToSend; nothing is sent", async () => {
    calls = 0;
    const cause = new RangeError("Invalid string length");
    const got = await recordAnchorBatch(db, claim, batch(cause)).catch((e: unknown) => e);
    expect(got).toBeInstanceOf(AnchorBatchTooLargeToSend);
    expect((got as Error).cause).toBe(cause);
    expect(calls).toBe(0);
  });

  it("any other error while serialising passes through as it is", async () => {
    calls = 0;
    const err = new TypeError("not a byte array");
    await expect(recordAnchorBatch(db, claim, batch(err))).rejects.toBe(err);
    expect(calls).toBe(0);
  });
});
