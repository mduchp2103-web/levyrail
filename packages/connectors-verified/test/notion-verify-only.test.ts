// ADR-032 §3.2: the two Notion types a verify-only call may name, and how each names its page.
import { createRegistry } from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import { notionCreatePageAdapter, notionUpdatePageAdapter } from "../src/index.js";

const A_PAGE = "1c2d3e4f-0000-4000-8000-00000000000a";
const B_PAGE = "1c2d3e4f-0000-4000-8000-00000000000b";

describe("Notion verify-only declarations", () => {
  const registry = createRegistry([notionUpdatePageAdapter, notionCreatePageAdapter]);

  it("notion.update_page: provider notion, the id is the prepared payload's page_id", () => {
    const v = registry.verifiable("notion.update_page");
    expect(v?.adapter).toBe(notionUpdatePageAdapter);
    expect(v?.provider).toBe("notion");
    if (v?.rule.kind !== "in_payload") throw new Error("expected in_payload");
    for (const page of [A_PAGE, B_PAGE]) {
      const { payload } = notionUpdatePageAdapter.prepare({
        page_id: page,
        properties: { Status: "Done" },
      });
      expect(v.rule.objectIdOf(payload)).toBe(page);
    }
    expect(v.rule.objectIdOf({})).toBeNull();
    expect(v.rule.objectIdOf({ page_id: 7 })).toBeNull();
  });

  it("notion.create_page: provider notion, the caller gives the new page's id", () => {
    const v = registry.verifiable("notion.create_page");
    expect(v?.adapter).toBe(notionCreatePageAdapter);
    expect([v?.provider, v?.rule]).toEqual(["notion", { kind: "from_caller" }]);
  });

  it("no other Notion type is verifiable by this declaration", () => {
    expect(registry.verifiable("notion.archive_page")).toBeNull();
  });
});
