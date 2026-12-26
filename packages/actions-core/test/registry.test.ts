// ADR-006 §2.1–§2.3, §5 items 4, 8, 9; docs/lev-013/spec.md §3.
import { cmsPublishSnapshot } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type Adapter,
  type AdapterContext,
  SnapshotError,
  actionSnapshot,
  createRegistry,
  customAdapter,
  effectiveCapabilities,
  httpRequestAdapter,
} from "../src/index.js";

const NONE = { execute: false, observe: false, verify: false, report_cost: false };
const stub = (over: Partial<Adapter>): Adapter => ({
  types: ["demo.do"],
  modes: ["delegated"],
  capabilities: NONE,
  prepare: (payload) => ({ payload_schema: "demo.v1", payload, target: null }),
  estimate: () => ({ state: "not_applicable", note: "none" }),
  verification_plan: () => [],
  ...over,
});
const managed = (over: Partial<Adapter> = {}): Adapter =>
  stub({
    types: ["cms.publish_post"],
    modes: ["managed"],
    capabilities: { ...NONE, execute: true },
    execute: () => Promise.resolve({ kind: "succeeded" }),
    ...over,
  });

describe("createRegistry", () => {
  const registry = createRegistry([customAdapter, httpRequestAdapter, managed()]);

  it("resolves an exact type and any verb of a served domain", () => {
    expect(registry.resolve("http.request", "delegated")).toBe(httpRequestAdapter);
    expect(registry.resolve("custom.send_invoice_email", "delegated")).toBe(customAdapter);
    expect(registry.resolve("custom.anything", "delegated")).toBe(customAdapter);
  });

  it("refuses an unregistered or malformed type as unknown_action_type", () => {
    for (const t of [
      "social.post",
      "http.get",
      "cms.delete_post",
      "Publish",
      "cms.",
      "a.b.c",
      "",
      "custom",
    ])
      expect(registry.resolve(t, "delegated")).toEqual({ refused: "unknown_action_type" });
    expect(registry.resolve(undefined as unknown as string, "delegated")).toEqual({
      refused: "unknown_action_type",
    });
  });

  it("refuses a mode the adapter does not support: custom and http.request are never managed", () => {
    expect(registry.resolve("custom.anything", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    expect(registry.resolve("http.request", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    expect(registry.resolve("cms.publish_post", "delegated")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    // An unknown type is unknown whatever the mode: the answer does not reveal a mode list.
    expect(registry.resolve("social.post", "managed")).toEqual({ refused: "unknown_action_type" });
  });

  it("stops at start-up on a wrong registration", () => {
    const bad: [Adapter[], RegExp][] = [
      [[stub({}), stub({})], /two adapters for type demo\.do/],
      [[customAdapter, stub({ types: { domain: "custom" } })], /two adapters for domain custom/],
      [[customAdapter, stub({ types: ["custom.special"] })], /inside domain custom/],
      [[stub({ types: ["Demo.do"] })], /invalid type/],
      [[stub({ types: ["a.b.c"] })], /invalid type/],
      [[stub({ types: { domain: "my-domain" } })], /invalid domain/],
      [[stub({ types: [] })], /no type/],
      [[stub({ modes: [] })], /no mode/],
      [[stub({ modes: ["auto" as never] })], /unknown mode/],
      [[stub({ modes: ["managed"] })], /managed mode needs the execute capability/],
      [
        [stub({ modes: ["managed"], capabilities: { ...NONE, execute: true } })],
        /managed mode needs the execute capability/,
      ],
      [
        [stub({ capabilities: { ...NONE, execute: true } })],
        /execute capability and method must agree/,
      ],
      [
        [stub({ execute: () => Promise.resolve({ kind: "succeeded" }) })],
        /execute capability and method must agree/,
      ],
      [
        [stub({ capabilities: { ...NONE, observe: true } })],
        /observe capability and method must agree/,
      ],
      [
        [stub({ capabilities: { ...NONE, report_cost: true } })],
        /report_cost capability and method must agree/,
      ],
    ];
    for (const [adapters, message] of bad) expect(() => createRegistry(adapters)).toThrow(message);
    expect(() => createRegistry([])).not.toThrow();
  });
});

describe("the custom adapter", () => {
  const payload = { anything: ["goes", 1, null], nested: { ok: true } };
  const declared = { state: "known", amount_micros: "0", currency: "USD", basis: "customer_estimate" } as const; // prettier-ignore

  it("keeps the payload, has no target and names its schema", () => {
    expect(customAdapter.prepare(payload)).toEqual({
      payload_schema: "levyrail.custom.v1",
      payload,
      target: null,
    });
  });

  it("takes the customer's estimate, always as customer_estimate, and refuses none", () => {
    const prepared = customAdapter.prepare(payload);
    expect(customAdapter.estimate(prepared, declared)).toEqual(declared);
    expect(customAdapter.estimate(prepared, { ...declared, basis: "server_cap" }).state).toBe(
      "known",
    );
    expect(customAdapter.estimate(prepared, { ...declared, basis: "server_cap" })).toMatchObject({
      basis: "customer_estimate",
    });
    expect(() => customAdapter.estimate(prepared, null)).toThrow(SnapshotError);
    expect(() =>
      customAdapter.estimate(prepared, { state: "not_applicable", note: "free" }),
    ).toThrow(SnapshotError);
    expect(() => customAdapter.estimate(prepared, { ...declared, amount_micros: "1.5" })).toThrow(
      SnapshotError,
    );
  });

  it("never yields a plan, so nothing about it can read as observed or verified", () => {
    const { snapshot } = actionSnapshot({
      action_type: "custom.send_invoice_email",
      execution_mode: "delegated",
      org_id: "org-a",
      agent_id: "agent-a",
      ...customAdapter.prepare({ verification: { check: "http_check" } }),
      estimate: declared,
      expires_at: "2026-12-10T10:00:00.000Z",
    });
    expect(customAdapter.verification_plan(snapshot)).toEqual([]);
    expect(effectiveCapabilities(customAdapter, snapshot)).toEqual(NONE);
    expect("execute" in customAdapter).toBe(false);
    expect("observe_result" in customAdapter).toBe(false);
  });
});

describe("effectiveCapabilities", () => {
  const snap = (payload: Record<string, unknown>) =>
    actionSnapshot({
      action_type: "http.request",
      execution_mode: "delegated",
      org_id: "org-a",
      agent_id: "agent-a",
      ...httpRequestAdapter.prepare(payload as never),
      estimate: { state: "known", amount_micros: "1", currency: "USD", basis: "customer_estimate" },
      expires_at: "2026-12-10T10:00:00.000Z",
    }).snapshot;
  const plain = { method: "POST", url: "https://api.example.com/x", summary: "s" };

  it("verify counts only when this snapshot has a plan", () => {
    expect(effectiveCapabilities(httpRequestAdapter, snap(plain)).verify).toBe(false);
    const withCheck = snap({
      ...plain,
      verification: {
        check: "http_check",
        url: "https://api.example.com/o/1",
        expect: { status: 200, body_contains: "done" },
      },
    });
    expect(effectiveCapabilities(httpRequestAdapter, withCheck)).toEqual({
      execute: false,
      observe: true,
      verify: true,
      report_cost: false,
    });
  });

  it("a WordPress snapshot gets no plan from another adapter", () => {
    const { snapshot } = cmsPublishSnapshot({
      org_id: "org-a",
      agent_id: "agent-a",
      site_id: "s",
      post_id: "1",
      draft_version: "v1",
      title: "t",
      content: "c",
      expires_at: "2026-12-10T10:00:00.000Z",
    });
    expect(httpRequestAdapter.verification_plan(snapshot)).toEqual([]);
  });
});

describe("tenant: what an adapter call receives (two tenants, two sites)", () => {
  it("the context of A's action never carries B's target or credential reference", async () => {
    const seen: AdapterContext[] = [];
    const recording = managed({
      execute: (ctx) => {
        seen.push(ctx);
        return Promise.resolve({ kind: "succeeded" });
      },
    });
    const registry = createRegistry([recording]);
    const tenants = [
      { org: "org-a", site: "site-a", ref: "cred/a" },
      { org: "org-b", site: "site-b", ref: "cred/b" },
    ];
    for (const t of tenants) {
      const adapter = registry.resolve("cms.publish_post", "managed");
      if ("refused" in adapter) throw new Error("not resolved");
      const { snapshot } = cmsPublishSnapshot({
        org_id: t.org,
        agent_id: `agent-${t.org}`,
        site_id: t.site,
        post_id: "1",
        draft_version: "v1",
        title: "t",
        content: "c",
        expires_at: "2026-12-10T10:00:00.000Z",
      });
      await adapter.execute?.({
        org_id: t.org,
        action_id: `action-${t.org}`,
        snapshot,
        credential_ref: t.ref,
        ports: {},
      });
    }
    expect(seen).toHaveLength(2);
    for (const [i, ctx] of seen.entries()) {
      const other = tenants[1 - i];
      const text = JSON.stringify(ctx);
      expect(ctx.org_id).toBe(tenants[i]?.org);
      expect(text).not.toContain(other?.org ?? "?");
      expect(text).not.toContain(other?.site ?? "?");
      expect(text).not.toContain(other?.ref ?? "?");
    }
  });
});
