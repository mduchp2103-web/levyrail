// ADR-011c §2: the receipt of a WooCommerce connector action says only what the contract allows.
// The provider `woocommerce` and the error `clock_skew` are the two new values; the published
// OpenAPI carries them wherever it carries the connector evidence lists.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONNECTOR_PROVIDERS } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const openapi: unknown = JSON.parse(readFileSync(join(root, "apps/api/openapi.json"), "utf8"));

/** Every `enum` array of the document that holds `member`. */
function enumsWith(node: unknown, member: string, found: string[][] = []): string[][] {
  if (Array.isArray(node)) for (const x of node) enumsWith(x, member, found);
  else if (typeof node === "object" && node !== null) {
    for (const [k, v] of Object.entries(node)) {
      if (k === "enum" && Array.isArray(v) && v.includes(member)) found.push(v as string[]);
      else enumsWith(v, member, found);
    }
  }
  return found;
}

describe("WooCommerce in the receipt contract (ADR-011c)", () => {
  it("the provider list gains woocommerce after teams", () => {
    // Not a fixed index or a whole-list check, so another provider added in the same period
    // (or later) needs no edit of this test.
    const providers: readonly string[] = CONNECTOR_PROVIDERS;
    expect(providers).toContain("woocommerce");
    expect(providers.indexOf("woocommerce")).toBeGreaterThan(providers.indexOf("teams"));
  });

  it("every published list of unknown reasons has clock_skew, before unrecognised", () => {
    // Not adjacent to `unrecognised`: the Discord test pins `credential_can_write` there.
    const lists = enumsWith(openapi, "credential_can_write");
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) {
      expect(list).toContain("clock_skew");
      expect(list.indexOf("clock_skew")).toBeLessThan(list.indexOf("unrecognised"));
    }
  });

  it("every published list of connector providers has woocommerce", () => {
    const lists = enumsWith(openapi, "search_console");
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) expect(list).toContain("woocommerce");
  });
});
