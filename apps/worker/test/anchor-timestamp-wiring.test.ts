// The wiring that turns the timestamp job on (ADR-035 §4 Jobs): with an authority the build
// enqueues each batch's job and the pass runs it; without one it enqueues none. And the lease
// rule: a job starts with as little as its budget left, which must outlast a timestamp request.
import { describe, expect, it } from "vitest";
import { ANCHOR_JOB_BUDGET_MS, ANCHOR_LEASE_SECONDS, anchorPassDeps } from "../src/anchor-pass.js";
import { TSA_TIMEOUT_MS, type TsaSetup } from "../src/anchor-tsa.js";

const SETUP = { chains: ["eip155:84532"], senders: new Map(), readers: new Map(), notes: [] };
const TSA: TsaSetup = {
  port: () => Promise.resolve({ kind: "unknown", reason: "timeout" }),
  trustAnchorsPem: "",
};

describe("anchor timestamp wiring (ADR-035 §4)", () => {
  it("with an authority the build enqueues and the job runs with it", () => {
    const d = anchorPassDeps(SETUP, () => undefined, undefined, TSA);
    expect(d?.build.timestamps).toBe(true);
    expect(d?.timestamp.tsa).toBe(TSA);
  });

  it("without one the build enqueues nothing and a claimed job sees no authority", () => {
    for (const d of [
      anchorPassDeps(SETUP, () => undefined),
      anchorPassDeps(SETUP, () => undefined, undefined, null),
    ]) {
      expect(d?.build.timestamps).toBe(false);
      expect(d?.timestamp.tsa).toBeNull();
    }
  });

  it("a job's budget outlasts two timestamp deadlines and fits in its lease", () => {
    expect(ANCHOR_JOB_BUDGET_MS).toBeGreaterThan(2 * TSA_TIMEOUT_MS);
    expect(ANCHOR_LEASE_SECONDS * 1000).toBeGreaterThanOrEqual(ANCHOR_JOB_BUDGET_MS);
  });
});
