// /docs-mcp says undo_action works only for a type that can be undone, with the status the spec
// names (docs/api-spec-v1.md, `409 not_undoable`). Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const text = read("infra/landing/public/docs-mcp.html")
  .replace(/<[^>]+>/g, "")
  .replace(/\s+/g, " ");

describe("the MCP page on undo_action", () => {
  it("says only an action type that can be undone is, and names the refusal", () => {
    expect(text).toContain(
      "Proposes the undo of an action that succeeded, if its type can be undone (otherwise 409 not_undoable):",
    );
    expect(read("docs/api-spec-v1.md")).toMatch(/409[^\n]*not_undoable|not_undoable[^\n]*409/);
  });
});
