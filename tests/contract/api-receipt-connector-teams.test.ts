// ADR-030 §2.5: the receipt of a Teams connector action says only what the contract allows. The
// provider `teams` and the `failed` value `author` are the two new values; the published OpenAPI
// carries them wherever it carries the connector evidence lists.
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

describe("Teams in the receipt contract (ADR-030 §2.5)", () => {
  it("the provider list gains teams after discord", () => {
    // Not a fixed index or a whole-list check, so another provider added in the same period
    // (or later) needs no edit of this test.
    const providers: readonly string[] = CONNECTOR_PROVIDERS;
    expect(providers).toContain("teams");
    expect(providers.indexOf("teams")).toBeGreaterThan(providers.indexOf("discord"));
  });

  it("every published list of failed checks has author, before unrecognised", () => {
    const lists = enumsWith(openapi, "object_older_than_token");
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) {
      expect(list).toContain("author");
      expect(list.indexOf("author")).toBe(list.indexOf("unrecognised") - 1);
    }
  });

  it("every published list of connector providers has teams", () => {
    const lists = enumsWith(openapi, "search_console");
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) expect(list).toContain("teams");
  });
});
