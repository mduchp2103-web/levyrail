// ADR-032 §3.2: which types a verify-only call may name, their provider and object rule.
import { describe, expect, it } from "vitest";
import {
  type Adapter,
  type VerifyOnly,
  createRegistry,
  customAdapter,
  httpRequestAdapter,
} from "../src/index.js";

const READ = { execute: false, observe: true, verify: true, report_cost: false };
const stub = (over: Partial<Adapter>): Adapter => ({
  types: ["demo.do"],
  modes: ["delegated"],
  capabilities: READ,
  prepare: (payload) => ({ payload_schema: "demo.v1", payload, target: null }),
  estimate: () => ({ state: "not_applicable", note: "none" }),
  verification_plan: () => [],
  observe_result: () => Promise.resolve({ kind: "inconclusive", code: "none" }),
  ...over,
});
const withoutObserve = (a: Adapter): Adapter => {
  const rest: Partial<Adapter> = { ...a };
  delete rest.observe_result;
  return rest as Adapter;
};
const inPayload: VerifyOnly = {
  provider: "demo",
  rule: { kind: "in_payload", objectIdOf: (p) => (typeof p.id === "string" ? p.id : null) },
};
const fromCaller: VerifyOnly = { provider: "demo", rule: { kind: "from_caller" } };
const byKey: VerifyOnly = {
  provider: "shop",
  rule: { kind: "by_key", objectKeyOf: (p) => (typeof p.handle === "string" ? p.handle : null) },
};

describe("registry.verifiable", () => {
  const update = stub({ types: ["demo.update"], verify_only: inPayload });
  const create = stub({ types: ["demo.create"], verify_only: fromCaller });
  const product = stub({ types: ["shop.update_product"], verify_only: byKey });
  const plain = stub({ types: ["demo.read_only"] });
  const reverse = stub({ types: ["demo.delete"], undo_only: true });
  const registry = createRegistry([
    customAdapter,
    httpRequestAdapter,
    update,
    create,
    product,
    plain,
    reverse,
  ]);

  it("gives the adapter, provider and rule of a declared type", () => {
    expect(registry.verifiable("demo.update")).toEqual({
      adapter: update,
      provider: "demo",
      rule: inPayload.rule,
    });
    expect(registry.verifiable("demo.create")).toEqual({
      adapter: create,
      provider: "demo",
      rule: { kind: "from_caller" },
    });
    const p = registry.verifiable("shop.update_product");
    expect(p?.provider).toBe("shop");
    expect(p?.rule.kind === "by_key" && p.rule.objectKeyOf({ handle: "mug" })).toBe("mug");
    const u = registry.verifiable("demo.update");
    expect(u?.rule.kind === "in_payload" && u.rule.objectIdOf({ id: "page-1" })).toBe("page-1");
  });

  it("is null for an unknown or malformed type, a type with no declaration, a domain and a reverse type", () => {
    for (const t of [
      "demo.unknown",
      "nothing.here",
      "Demo.update",
      "demo",
      "",
      "demo.update ",
      "http.request",
      "custom.send_invoice_email",
      "demo.read_only",
      "demo.delete",
    ])
      expect([t, registry.verifiable(t)]).toEqual([t, null]);
    expect(registry.verifiable(42 as unknown as string)).toBeNull();
  });

  it("stops at start-up on a wrong declaration, each at its own guard", () => {
    const wrong: [string, Adapter, RegExp][] = [
      [
        "domain",
        stub({ types: { domain: "demo" }, verify_only: fromCaller }),
        /exact forward types/,
      ],
      [
        "reverse",
        stub({ types: ["demo.undo"], undo_only: true, verify_only: fromCaller }),
        /exact forward types/,
      ],
      [
        "no verify",
        stub({ capabilities: { ...READ, verify: false }, verify_only: fromCaller }),
        /verify and observe capabilities/,
      ],
      [
        "no observe",
        withoutObserve(
          stub({ capabilities: { ...READ, observe: false }, verify_only: fromCaller }),
        ),
        /verify and observe capabilities/,
      ],
      [
        "provider",
        stub({ verify_only: { ...fromCaller, provider: "Not valid" } }),
        /invalid provider/,
      ],
      [
        "provider of 33 characters",
        stub({ verify_only: { ...fromCaller, provider: `p${"a".repeat(32)}` } }),
        /invalid provider/,
      ],
      [
        "provider type",
        stub({ verify_only: { ...fromCaller, provider: 7 as unknown as string } }),
        /invalid provider/,
      ],
      ["null declaration", stub({ verify_only: null as unknown as VerifyOnly }), /not an object/],
      [
        "null rule",
        stub({ verify_only: { provider: "demo", rule: null as never } }),
        /invalid object rule/,
      ],
      [
        "kind",
        stub({ verify_only: { provider: "demo", rule: { kind: "by_id" } as never } }),
        /invalid object rule/,
      ],
      [
        "in_payload without objectIdOf",
        stub({ verify_only: { provider: "demo", rule: { kind: "in_payload" } as never } }),
        /invalid object rule/,
      ],
      [
        "by_key without objectKeyOf",
        stub({ verify_only: { provider: "demo", rule: { kind: "by_key" } as never } }),
        /invalid object rule/,
      ],
      [
        "from_caller with objectIdOf",
        stub({
          verify_only: {
            provider: "demo",
            rule: { kind: "from_caller", objectIdOf: () => "x" } as never,
          },
        }),
        /invalid object rule/,
      ],
      [
        "in_payload with objectKeyOf",
        stub({
          verify_only: {
            provider: "demo",
            rule: { ...inPayload.rule, objectKeyOf: () => "x" } as never,
          },
        }),
        /invalid object rule/,
      ],
      [
        "by_key with canonicalObjectId",
        stub({
          verify_only: {
            provider: "shop",
            rule: { ...byKey.rule, canonicalObjectId: (x: string) => x } as never,
          },
        }),
        /invalid object rule/,
      ],
      [
        "canonicalObjectId not a function",
        stub({
          verify_only: {
            provider: "demo",
            rule: { kind: "from_caller", canonicalObjectId: "lower" } as never,
          },
        }),
        /invalid object rule/,
      ],
    ];
    for (const [name, a, message] of wrong)
      expect(() => createRegistry([a]), name).toThrow(message);
    // A shorter provider of the same letters, and a canonical spelling on both id rules, are fine.
    createRegistry([stub({ verify_only: { ...fromCaller, provider: `p${"a".repeat(31)}` } })]);
    createRegistry([
      stub({
        types: ["demo.a"],
        verify_only: {
          provider: "demo",
          rule: {
            kind: "in_payload",
            objectIdOf: () => "x",
            canonicalObjectId: (x) => x,
          },
        },
      }),
      stub({
        types: ["demo.b"],
        verify_only: {
          provider: "demo",
          rule: { kind: "from_caller", canonicalObjectId: (x) => x },
        },
      }),
    ]);
  });

  it("answers the declaration checked at start-up, not a later change to the adapter", () => {
    const a = stub({ types: ["demo.live"], verify_only: fromCaller });
    const r = createRegistry([a]);
    (a as { verify_only?: VerifyOnly }).verify_only = {
      provider: "other",
      rule: { kind: "from_caller" },
    };
    expect(r.verifiable("demo.live")?.provider).toBe("demo");
    delete (a as { verify_only?: VerifyOnly }).verify_only;
    expect(r.verifiable("demo.live")?.provider).toBe("demo");
  });
});
