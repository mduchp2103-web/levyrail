// ADR-033 §2.2: createVerifyAfter checks its options once, and each run gets its own ledger and its
// own port, so two keys or two orgs never share state (rule 2: the tenant is the key's).
import { describe, expect, it } from "vitest";
import {
  createVerifyAfter,
  LevyrailGateError,
  type MappedTool,
  type VerificationsPort,
} from "../src/index.js";

const tool: MappedTool = { type: "notion.create_page", expected: () => ({ title: "x" }) };
const KEY_A = "lr_test_aaaa1111_" + "A".repeat(43);
const KEY_B = "lr_test_bbbb2222_" + "B".repeat(43);

function portFor(key: string, log: string[]): VerificationsPort {
  return {
    create: () => {
      log.push(key);
      return Promise.resolve({ verification_id: "v1", state: "done", verdict: "VERIFIED" });
    },
    get: () => Promise.reject(new Error("not used")),
  };
}

describe("options", () => {
  it.each([
    ["a bad gate", { gate: "maybe" }],
    ["a bad unmapped", { unmapped: "sometimes" }],
    ["a bad onNoVerdict", { onNoVerdict: "ajar" }],
    ["a fractional minVerified", { minVerified: 1.5 }],
    ["too many gate rounds", { maxGateRounds: 11 }],
    ["an unknown source", { source: "mine" }],
    ["readOnly as text", { readOnly: "search" }],
    ["an empty key", { apiKey: "" }],
  ])("refuses %s", (_n, extra) => {
    expect(() =>
      createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A, ...(extra as object) }),
    ).toThrow(RangeError);
  });

  it("needs a key or a port, and a type and expected for each tool", () => {
    expect(() => createVerifyAfter({ tools: { t: tool } })).toThrow(RangeError);
    expect(() =>
      createVerifyAfter({ tools: { t: { type: "", expected: tool.expected } }, apiKey: KEY_A }),
    ).toThrow(RangeError);
  });

  it("never prints the key", () => {
    const va = createVerifyAfter({ tools: { t: tool }, apiKey: KEY_A });
    expect(String(va)).toBe("VerifyAfter(tools=t, gate=required)");
    expect(String(va)).not.toContain(KEY_A);
  });

  it("checks the timing options when a run is made", () => {
    const va = createVerifyAfter({
      tools: { t: tool },
      verifications: portFor(KEY_A, []),
      waitMs: -1,
    });
    expect(() => va.run()).toThrow(RangeError);
  });
});

describe("runs", () => {
  it("gives each run its own ledger and, with a function of the key, its own port", async () => {
    const log: string[] = [];
    const va = createVerifyAfter({ tools: { t: tool }, verifications: (k) => portFor(k, log) });
    const a = va.run({ apiKey: KEY_A, runId: "thread-a" });
    const b = va.run({ apiKey: KEY_B });
    const ca = a.before("t", {});
    const cb = b.before("t", {});
    if (ca === null || cb === null) throw new Error("mapped");
    await a.after(ca, {});
    await b.after(cb, {});
    expect(log).toEqual([KEY_A, KEY_B]);
    expect([a.calls.length, b.calls.length]).toEqual([1, 1]);
    expect(a.runId).toBe("thread-a");
    expect(b.runId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refuses a per-run key when one fixed port was given", () => {
    const va = createVerifyAfter({ tools: { t: tool }, verifications: portFor(KEY_A, []) });
    expect(() => va.run({ apiKey: KEY_B })).toThrow(RangeError);
  });

  it("refuses a run with no key when the port is made from the key", () => {
    const va = createVerifyAfter({ tools: { t: tool }, verifications: (k) => portFor(k, []) });
    expect(() => va.run()).toThrow(RangeError);
  });

  it("ends a required run with no verified write in LevyrailGateError", async () => {
    const va = createVerifyAfter({ tools: { t: tool }, verifications: portFor(KEY_A, []) });
    await expect(va.run().finish()).rejects.toBeInstanceOf(LevyrailGateError);
  });
});
