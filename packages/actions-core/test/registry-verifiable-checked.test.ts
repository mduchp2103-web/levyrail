// ADR-032 §3.2: registry.verifiable answers the very rule that start-up checked, read once, even
// from an adapter whose declaration is a getter (C4's nit on #1921).
import { describe, expect, it } from "vitest";
import { type Adapter, type VerifyObjectRule, createRegistry } from "../src/index.js";

const READ = { execute: false, observe: true, verify: true, report_cost: false };

describe("registry.verifiable keeps the checked rule", () => {
  it("a rule read a second time is never the one answered", () => {
    const checked: VerifyObjectRule = {
      kind: "in_payload",
      objectIdOf: (p) => (typeof p.id === "string" ? p.id : null),
    };
    const later: VerifyObjectRule = { kind: "from_caller" };
    let reads = 0;
    const adapter: Adapter = {
      types: ["demo.do"],
      modes: ["delegated"],
      capabilities: READ,
      prepare: (payload) => ({ payload_schema: "demo.v1", payload, target: null }),
      estimate: () => ({ state: "not_applicable", note: "none" }),
      verification_plan: () => [],
      observe_result: () => Promise.resolve({ kind: "inconclusive", code: "none" }),
      verify_only: {
        provider: "demo",
        get rule() {
          reads += 1;
          return reads === 1 ? checked : later;
        },
      },
    };
    const registry = createRegistry([adapter]);
    expect(registry.verifiable("demo.do")?.rule).toBe(checked);
    expect(reads).toBe(1);
  });
});
