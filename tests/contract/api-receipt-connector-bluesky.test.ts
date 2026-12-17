// docs/connectors/bluesky.md: the receipt of a Bluesky connector action says only what the contract
// allows. The provider `bluesky` is the only new value (every code the type uses already exists);
// the published OpenAPI carries it wherever it carries the connector evidence providers.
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

describe("Bluesky in the receipt contract", () => {
  it("the provider list gains bluesky after discord and keeps the earlier ones in order", () => {
    // Not an exact prefix: a later provider joins the list without an edit of this test.
    const list: readonly string[] = CONNECTOR_PROVIDERS;
    expect(list.slice(0, 7)).toEqual([
      "stripe",
      "shopify",
      "notion",
      "slack",
      "webflow",
      "search_console",
      "discord",
    ]);
    expect(list).toContain("bluesky");
    expect(list.indexOf("bluesky")).toBeGreaterThan(list.indexOf("discord"));
  });

  it("every published list of connector providers has bluesky", () => {
    const lists = enumsWith(openapi, "search_console");
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) expect(list).toContain("bluesky");
  });
});
