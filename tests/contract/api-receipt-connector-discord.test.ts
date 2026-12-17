// ADR-029 §2.5: the receipt of a Discord connector action says only what the contract allows. The
// provider `discord` and the error `credential_can_write` are the two new values; the published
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

describe("Discord in the receipt contract (ADR-029 §2.5)", () => {
  it("the provider list gains discord after the six it had, in order", () => {
    // A prefix, not the whole list: a later provider is appended after `discord` without editing this test.
    expect([...CONNECTOR_PROVIDERS].slice(0, 7)).toEqual([
      "stripe",
      "shopify",
      "notion",
      "slack",
      "webflow",
      "search_console",
      "discord",
    ]);
  });

  it("every published list of connector read errors has credential_can_write, before unrecognised", () => {
    const lists = enumsWith(openapi, "scope_missing");
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) {
      expect(list).toContain("credential_can_write");
      expect(list.indexOf("credential_can_write")).toBe(list.indexOf("unrecognised") - 1);
    }
  });

  it("every published list of connector providers has discord", () => {
    const lists = enumsWith(openapi, "search_console");
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) expect(list).toContain("discord");
  });
});
