// ADR-032 §3.2: the types a verify-only call may name among this package's adapters, the Notion
// object rules, and the one spelling of a Notion id.
import { type Adapter, actionSnapshot, createRegistry } from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import * as pkg from "../src/index.js";
import { notionCreatePageAdapter, notionUpdatePageAdapter } from "../src/index.js";

const A_PAGE = "1c2d3e4f-0000-4000-8000-00000000000a";
const B_PAGE = "1c2d3e4f-0000-4000-8000-00000000000b";

/** Every adapter this package exports, so a new declaration cannot slip in unseen. */
const ALL = Object.entries(pkg)
  .filter(([name]) => name.endsWith("Adapter"))
  .map(([, a]) => a as Adapter);

describe("verify-only declarations of the connector adapters", () => {
  const registry = createRegistry(ALL);

  it("exactly the Notion and Shopify forward types are verifiable; no reverse type is", () => {
    expect(ALL.length).toBeGreaterThanOrEqual(20);
    const types = ALL.flatMap((a) => (Array.isArray(a.types) ? (a.types as string[]) : []));
    const verifiable = types.filter((t) => registry.verifiable(t) !== null).sort();
    expect(verifiable).toEqual([
      "notion.create_page",
      "notion.update_page",
      "shopify.publish_article",
      "shopify.publish_product",
      "shopify.refund_order",
    ]);
    for (const t of types.filter((t) => registry.undoOnly(t)))
      expect([t, registry.verifiable(t)]).toEqual([t, null]);
  });

  it("notion.update_page: the id is the prepared payload's page_id, and the provider is the plan's", () => {
    const v = registry.verifiable("notion.update_page");
    expect(v?.adapter).toBe(notionUpdatePageAdapter);
    if (v?.rule.kind !== "in_payload") throw new Error("expected in_payload");
    for (const page of [A_PAGE, B_PAGE]) {
      const prepared = notionUpdatePageAdapter.prepare({
        page_id: page,
        properties: { Status: "Done" },
      });
      expect(v.rule.objectIdOf(prepared.payload)).toBe(page);
      const [planned] = notionUpdatePageAdapter.verification_plan(
        actionSnapshot({
          action_type: "notion.update_page",
          execution_mode: "delegated",
          org_id: page === A_PAGE ? "org-a" : "org-b",
          agent_id: "agent-a",
          payload_schema: prepared.payload_schema,
          payload: prepared.payload,
          target: prepared.target,
          estimate: {
            state: "known",
            amount_micros: "0",
            currency: "USD",
            basis: "customer_estimate",
          },
          expires_at: "2026-12-06T00:00:00Z",
        }).snapshot,
      );
      expect((planned?.params as { provider?: string }).provider).toBe(v.provider);
    }
    expect(v.rule.objectIdOf({})).toBeNull();
    expect(v.rule.objectIdOf({ page_id: 7 })).toBeNull();
  });

  it("notion.create_page: the caller gives the new page's id", () => {
    const v = registry.verifiable("notion.create_page");
    expect(v?.adapter).toBe(notionCreatePageAdapter);
    expect([v?.provider, v?.rule.kind]).toEqual(["notion", "from_caller"]);
  });

  it("both Notion rules give an id's one spelling: undashed and upper case are the same id", () => {
    for (const t of ["notion.update_page", "notion.create_page"]) {
      const rule = registry.verifiable(t)?.rule;
      if (rule === undefined || rule.kind === "by_key" || rule.canonicalObjectId === undefined)
        throw new Error(`expected a canonical spelling for ${t}`);
      for (const spelling of [A_PAGE, A_PAGE.toUpperCase(), A_PAGE.replace(/-/g, "")])
        expect([t, rule.canonicalObjectId(spelling)]).toEqual([t, A_PAGE]);
      expect(rule.canonicalObjectId(B_PAGE)).not.toBe(A_PAGE);
      for (const bad of ["", "page", `${A_PAGE}0`, A_PAGE.slice(1), "g".repeat(32)])
        expect([t, bad, rule.canonicalObjectId(bad)]).toEqual([t, bad, null]);
    }
  });
});
